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
import java.util.regex.Pattern;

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
                          @Value("${app.extraction.model:gpt-5.4-mini-2026-03-17}") String model,
                          @Value("${app.campaign.search.planner-model:}") String plannerModel) {
        this(RestClient.builder().requestFactory(transport()), json, clock, enabled, key, model, plannerModel);
    }

    CampaignSearchPlanner(RestClient.Builder builder, ObjectMapper json, Clock clock, boolean enabled, String key,
                          String model, String plannerModel) {
        this(builder, json, clock, enabled, key, plannerModel.isBlank() ? model : plannerModel.strip());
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
            if (plan.isEmpty() || !CampaignSearch.coversAlternatives(CampaignSearch.basicPlan(query), plan, reference)) {
                return List.of();
            }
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
    private static final Pattern STATUS = Pattern.compile(
            "(?<![\\p{L}\\p{N}_])(방문\\s+완료|리뷰\\s+완료|신청|선정|applied|selected|visited|review_completed)(?![\\p{L}\\p{N}_])");
    private static final Pattern DATE_FIELD = Pattern.compile(
            "(?<![\\p{L}\\p{N}_])(리뷰\\s+마감|방문|재지원)(?![\\p{L}\\p{N}_])");
    private static final Pattern DATE = Pattern.compile(
            "(?<![\\p{L}\\p{N}_])(내일모레|오늘|내일|모레|[0-9]{4}-[0-9]{2}-[0-9]{2})(?![\\p{L}\\p{N}_])");

    static boolean grounded(CampaignSearch.Branch branch, String source, LocalDate reference) {
        return reference != null && matchesTerm(branch, source, reference);
    }

    // The controller repeats structural coverage only. plan() also checks relative dates against its clock.
    static boolean matchesTerm(CampaignSearch.Branch branch, String source, LocalDate reference) {
        if (!branch.valid()) return false;
        String remaining = source.toLowerCase(Locale.ROOT);
        if (remaining.contains("제외") || remaining.contains("아닌") || remaining.contains("빼고")) return false;

        var status = STATUS.matcher(remaining);
        if (status.find()) {
            Campaign.Status required = switch (status.group().replaceAll("\\s+", " ")) {
                case "신청", "applied" -> Campaign.Status.APPLIED;
                case "선정", "selected" -> Campaign.Status.SELECTED;
                case "방문 완료", "visited" -> Campaign.Status.VISITED;
                case "리뷰 완료", "review_completed" -> Campaign.Status.REVIEW_COMPLETED;
                default -> throw new IllegalStateException();
            };
            if (branch.status() != required || status.find()) return false;
            remaining = status.replaceFirst(" ");
        } else if (branch.status() != null) {
            return false;
        }

        var dates = DATE.matcher(remaining);
        if (dates.find()) {
            if (branch.dateField() == null) return false;
            int start = dates.start();
            int end = dates.end();
            String first = dates.group();
            if (!matchesDate(first, branch.from(), reference)) return false;
            if (dates.find()) {
                String separator = remaining.substring(end, dates.start()).strip();
                if (!separator.matches("[~～–—-]")) return false;
                if (!matchesDate(dates.group(), branch.through(), reference)) return false;
                end = dates.end();
                if (dates.find()) return false;
            } else if (!branch.from().equals(branch.through())) {
                return false;
            }
            remaining = remaining.substring(0, start) + " " + remaining.substring(end);
            var field = DATE_FIELD.matcher(remaining);
            if (!field.find()) return false;
            CampaignSearch.DateField required = switch (field.group().replaceAll("\\s+", " ")) {
                case "방문" -> CampaignSearch.DateField.VISIT;
                case "리뷰 마감" -> CampaignSearch.DateField.REVIEW;
                case "재지원" -> CampaignSearch.DateField.REAPPLY;
                default -> throw new IllegalStateException();
            };
            if (branch.dateField() != required || field.find()) return false;
            remaining = field.replaceFirst(" ");
        } else if (branch.dateField() != null) {
            return false;
        }

        if (branch.keyword() != null && !source.toLowerCase(Locale.ROOT).contains(branch.keyword().toLowerCase(Locale.ROOT))) return false;
        String keyword = remaining.strip().replaceAll("\\s+", " ");
        return keyword.isEmpty() ? branch.keyword() == null
                : branch.keyword() != null && keyword.equals(branch.keyword().toLowerCase(Locale.ROOT).replaceAll("\\s+", " "));
    }

    private static boolean matchesDate(String token, LocalDate actual, LocalDate reference) {
        int days = switch (token) {
            case "오늘" -> 0;
            case "내일" -> 1;
            case "내일모레", "모레" -> 2;
            default -> -1;
        };
        if (days < 0) return token.equals(actual.toString());
        return reference == null || actual.equals(reference.plusDays(days));
    }

    private static boolean allowed(JsonNode value, Set<String> values) {
        return value.isNull() || values.contains(value.textValue());
    }
}
