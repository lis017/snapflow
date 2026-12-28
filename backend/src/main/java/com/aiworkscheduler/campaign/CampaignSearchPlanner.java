package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.io.IOException;
import java.net.http.HttpClient;
import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;

@Component
class CampaignSearchPlanner {
    private static final Set<String> STATUSES = Set.of("APPLIED", "SELECTED", "VISITED", "REVIEW_COMPLETED");
    private static final Set<String> DATE_FIELDS = Set.of("VISIT", "REVIEW", "REAPPLY");
    private static final String SYSTEM = """
            Convert the user's campaign search into at most four independent filters.
            Return a JSON object with branches: an array of objects with these exact nullable keys:
            keyword (literal campaign name term), status (APPLIED, SELECTED, VISITED, REVIEW_COMPLETED),
            dateField (VISIT, REVIEW, REAPPLY), from and through (YYYY-MM-DD, both endpoints inclusive).
            Split alternatives into branches. Preserve conjunctions within a branch.
            Include at least one filter per branch. Use null for unspecified keys.
            Resolve relative days only from the provided reference date. Return no branches if unclear.
            Return filter data only. Never request data, execute actions or return SQL.
            """;

    private final RestClient client;
    private final ObjectMapper json;
    private final String model;
    private final Clock clock;
    private final boolean enabled;
    private final Semaphore slots = new Semaphore(2);

    @Autowired
    CampaignSearchPlanner(ObjectMapper json, Clock clock,
                          @Value("${app.campaign.search.planner-enabled:false}") boolean enabled,
                          @Value("${app.extraction.api-key:}") String key,
                          @Value("${app.extraction.model:gpt-5.4-mini-2026-03-17}") String model) {
        this(RestClient.builder().requestFactory(transport()), json, clock, enabled, key, model);
    }

    private static JdkClientHttpRequestFactory transport() {
        var transport = new JdkClientHttpRequestFactory(HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build());
        transport.setReadTimeout(Duration.ofSeconds(5));
        return transport;
    }

    CampaignSearchPlanner(RestClient.Builder builder, ObjectMapper json, Clock clock, boolean enabled, String key, String model) {
        this.client = builder.baseUrl("https://api.openai.com/v1")
                .defaultHeaders(headers -> headers.setBearerAuth(key)).build();
        this.json = json;
        this.model = model;
        this.clock = clock;
        this.enabled = enabled && !key.isBlank() && !model.isBlank();
    }

    List<CampaignSearch.Branch> plan(String query) {
        if (!enabled || !slots.tryAcquire()) return List.of();
        try {
            var reference = LocalDate.now(clock.withZone(ZoneId.of("Asia/Seoul")));
            var response = client.post().uri("/responses").contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("model", model, "store", false, "max_output_tokens", 600,
                            "text", Map.of("format", Map.of("type", "json_object")),
                            "input", List.of(Map.of("role", "system", "content", SYSTEM
                                            + "\nReference date (Asia/Seoul): " + reference),
                                    Map.of("role", "user", "content", query))))
                    .retrieve().body(JsonNode.class);
            var plan = parse(response);
            if (plan.stream().anyMatch(branch -> !grounded(branch, query, reference))) return List.of();
            return plan;
        } catch (RuntimeException | IOException unavailable) {
            return List.of();
        } finally {
            slots.release();
        }
    }

    List<CampaignSearch.Branch> parse(JsonNode response) throws IOException {
        if (response == null || !response.path("status").asText().equals("completed")) return List.of();
        for (var output : response.path("output")) {
            if (!output.path("type").asText().equals("message")) continue;
            for (var part : output.path("content")) {
                if (!part.path("type").asText().equals("output_text") || !part.path("text").isTextual()) continue;
                var proposed = json.readTree(part.path("text").textValue());
                if (proposed == null || !proposed.isObject() || proposed.size() != 1) return List.of();
                var branches = proposed.path("branches");
                if (!branches.isArray() || branches.isEmpty() || branches.size() > CampaignSearch.MAX_BRANCHES) return List.of();
                for (var branch : branches) {
                    if (!branch.isObject() || branch.size() != 5
                            || !List.of("keyword", "status", "dateField", "from", "through").stream()
                                    .allMatch(field -> branch.path(field).isNull() || branch.path(field).isTextual())) return List.of();
                    if (!allowed(branch.path("status"), STATUSES) || !allowed(branch.path("dateField"), DATE_FIELDS)) return List.of();
                }
                var plan = json.convertValue(branches, new TypeReference<List<CampaignSearch.Branch>>() {});
                var seen = new HashSet<List<?>>();
                for (var branch : plan) {
                    if (!branch.valid()) return List.of();
                    var keyword = branch.keyword() == null ? null : branch.keyword().toLowerCase(Locale.ROOT);
                    if (!seen.add(Arrays.asList(keyword, branch.status(), branch.dateField(), branch.from(), branch.through()))) {
                        return List.of();
                    }
                }
                return List.copyOf(plan);
            }
        }
        return List.of();
    }
    static boolean grounded(CampaignSearch.Branch branch, String source, LocalDate reference) {
        String query = source.toLowerCase(Locale.ROOT);
        if (query.contains("제외") || query.contains("아닌") || query.contains("빼고")) return false;
        if (branch.keyword() != null && !query.contains(branch.keyword().toLowerCase(Locale.ROOT))) return false;
        if (branch.status() != null) {
            String label = switch (branch.status()) {
                case APPLIED -> "신청";
                case SELECTED -> "선정";
                case VISITED -> "방문 완료";
                case REVIEW_COMPLETED -> "리뷰 완료";
            };
            if (!query.contains(label) && !query.contains(branch.status().name().toLowerCase(Locale.ROOT))) return false;
        }
        if (branch.dateField() == null) return true;
        String label = switch (branch.dateField()) {
            case VISIT -> "방문";
            case REVIEW -> "리뷰 마감";
            case REAPPLY -> "재지원";
        };
        if (!query.contains(label)) return false;
        if (query.contains(branch.from().toString()) && query.contains(branch.through().toString())) return true;
        return branch.from().equals(branch.through()) && (
                query.contains("오늘") && branch.from().equals(reference)
                || query.contains("내일") && branch.from().equals(reference.plusDays(1))
                || query.contains("모레") && branch.from().equals(reference.plusDays(2)));
    }

    private static boolean allowed(JsonNode value, Set<String> values) {
        return value.isNull() || values.contains(value.textValue());
    }
}
