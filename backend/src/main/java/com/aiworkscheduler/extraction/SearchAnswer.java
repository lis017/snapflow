package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;

@RestController
class SearchAnswer {
    private static final Pattern OBVIOUS_IDENTIFIER = Pattern.compile(
            "@|(?:\\p{Nd}[\\p{Zs}\\p{Pd}\\p{Cf}().+/·−]*+){7,}\\p{Nd}");

    private static final Pattern RESERVATION_QUESTION = Pattern.compile(
            "예약|빈\\s*자리|빈\\s*시간|좌석.{0,12}남아|\\b(?:booking|reservations?|book\\s+(?:a\\s+)?(?:table|slot)|available\\s+(?:slots?|tables?)|(?:slot|table)\\s+availability)\\b",
            Pattern.CASE_INSENSITIVE);
    private static final String RESERVATION_SOURCE_NOTE = "웹 출처를 확인했습니다. 예약 가능 시간은 아래에서 별도로 조회해 주세요.";

    private final SearchAnswerProviders providers;
    private final int hourlyLimit;
    private final Semaphore slots = new Semaphore(2);
    private final java.util.concurrent.ExecutorService searches = Executors.newFixedThreadPool(8);
    private long hour = -1;
    private int accepted;

    SearchAnswer(SearchAnswerProviders providers, @Value("${app.search-answer.hourly-limit:0}") int hourlyLimit) {
        this.providers = providers;
        this.hourlyLimit = hourlyLimit;
    }

    @PreDestroy
    void shutdown() {
        searches.shutdownNow();
    }

    @GetMapping("/api/campaigns/search-answer/availability")
    ResponseEntity<Map<String, Boolean>> availability() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("enabled", enabled()));
    }

    private boolean enabled() {
        return hourlyLimit > 0 && providers.configured();
    }

    @PostMapping(value = "/api/campaigns/search-answer", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    ResponseEntity<Answer> answer(@RequestParam String question, @RequestParam(required = false) MultipartFile image,
                                  @RequestParam(defaultValue = "false") boolean consent) {
        question = question.replace("\r\n", "\n").replace('\r', '\n');
        if (!consent || question.isBlank() || question.length() > 500
                || (image != null && (image.isEmpty() || image.getSize() > 2_000_000))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (!enabled()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        if (!slots.tryAcquire()) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
        try {
            String photo = image == null ? null : Screenshot.dataUrl(image);
            if (!reserve()) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(search(question.strip(), photo));
        } finally {
            slots.release();
        }
    }

    private synchronized boolean reserve() {
        long current = Instant.now().getEpochSecond() / 3600;
        if (current > hour) {
            hour = current;
            accepted = 0;
        }
        if (accepted >= hourlyLimit) return false;
        accepted++;
        return true;
    }

    private Answer search(String question, String photo) {
        List<Query> queries;
        try {
            queries = queries(providers.plan(question, photo), photo != null);
        } catch (RuntimeException failure) {
            queries = List.of();
        }
        if (queries.isEmpty()) return new Answer("unavailable", List.of(), List.of());
        var tasks = queries.stream().map(query -> CompletableFuture.supplyAsync(
                () -> providers.find(query), searches).exceptionally(failure -> null)).toList();
        var sources = new ArrayList<Source>();
        record SourceKey(String kind, String url, String imageUrl) {}
        var seen = new HashSet<SourceKey>();
        int failures = 0;
        for (var task : tasks) {
            var hits = task.join();
            if (hits == null) {
                failures++;
                continue;
            }
            for (var hit : hits) {
                if (seen.add(new SourceKey(hit.kind(), hit.url(), "image".equals(hit.kind()) ? hit.imageUrl() : null))) {
                    sources.add(new Source(sources.size() + 1, hit.kind(), hit.title(), hit.url(), hit.snippet(), hit.imageUrl()));
                }
            }
        }
        if (sources.isEmpty()) return new Answer(failures > 0 ? "unavailable" : "empty", List.of(), List.of());
        List<Section> sections;
        try {
            sections = sections(providers.answer(question, photo, sources), sources);
            if (!sections.isEmpty() && aboutReservations(question, sections)) {
                Section source = sections.stream().filter(SearchAnswer::suggestsReservation).findFirst().orElse(sections.getFirst());
                sections = List.of(new Section(RESERVATION_SOURCE_NOTE, source.sourceIds(), source.nextTool()));
            }
        } catch (RuntimeException failure) {
            sections = List.of();
        }
        return new Answer(sections.isEmpty() ? "sources_only" : failures > 0 ? "partial" : "complete", sections, sources);
    }

    private static boolean aboutReservations(String question, List<Section> sections) {
        return mentionsReservation(question)
                || sections.stream().anyMatch(section -> suggestsReservation(section) || mentionsReservation(section.text()));
    }

    private static boolean mentionsReservation(String text) {
        String normalized = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFKC);
        return RESERVATION_QUESTION.matcher(normalized).find();
    }

    private static boolean suggestsReservation(Section section) {
        return section.nextTool() != null && "reservation".equals(section.nextTool().tool());
    }

    private static List<Query> queries(JsonNode plan, boolean photo) {
        var unique = new LinkedHashSet<Query>();
        if (plan == null || !plan.isArray() || plan.size() > 4) return List.of();
        for (var item : plan) {
            String kind = item.path("kind").asText();
            var queryNode = item.path("query");
            if (!queryNode.isTextual()) return List.of();
            String query = queryNode.textValue().strip();
            if ((!kind.equals("web") && !kind.equals("image")) || query.isBlank() || query.length() > 140
                    || query.codePoints().anyMatch(Character::isISOControl)
                    || OBVIOUS_IDENTIFIER.matcher(java.text.Normalizer.normalize(query, java.text.Normalizer.Form.NFKC)).find()) return List.of();
            unique.add(new Query(kind, query));
        }
        if (photo && (!unique.stream().anyMatch(query -> query.kind().equals("image"))
                || !unique.stream().anyMatch(query -> query.kind().equals("web")))) return List.of();
        return List.copyOf(unique);
    }

    private static List<Section> sections(JsonNode draft, List<Source> sources) {
        if (draft == null || !draft.isArray() || draft.size() > 5) return List.of();
        var result = new ArrayList<Section>();
        for (var item : draft) {
            var textNode = item.path("text");
            if (!textNode.isTextual()) continue;
            String text = textNode.textValue();
            var refs = item.path("sourceIds");
            if (text.isBlank() || text.length() > 600 || !refs.isArray() || refs.isEmpty() || refs.size() > 6) continue;
            var ids = new LinkedHashSet<Integer>();
            boolean hasTextEvidence = false;
            for (var ref : refs) {
                if (ref.isIntegralNumber() && ref.canConvertToInt() && ref.intValue() >= 1 && ref.intValue() <= sources.size()) {
                    int id = ref.intValue();
                    var source = sources.get(id - 1);
                    if ("web".equals(source.kind()) && source.snippet() != null && !source.snippet().isBlank()) {
                        hasTextEvidence = true;
                    }
                    ids.add(id);
                } else {
                    ids.clear();
                    break;
                }
            }
            if (hasTextEvidence && !ids.isEmpty()) {
                result.add(new Section(text, List.copyOf(ids), nextTool(item.path("nextTool"), ids, sources)));
            }
        }
        return result;
    }

    private static NextTool nextTool(JsonNode proposal, LinkedHashSet<Integer> sectionIds, List<Source> sources) {
        if (!proposal.isObject() || proposal.size() != 2) return null;
        String name = proposal.path("tool").asText();
        if (!name.equals("compare") && !name.equals("place") && !name.equals("reservation")) return null;
        JsonNode refs = proposal.path("sourceIds");
        if (!refs.isArray() || refs.isEmpty() || refs.size() > 6) return null;
        var valid = new LinkedHashSet<Integer>();
        for (var ref : refs) {
            if (!ref.isIntegralNumber() || !ref.canConvertToInt() || !sectionIds.contains(ref.intValue())) return null;
            Source source = sources.get(ref.intValue() - 1);
            if (!"web".equals(source.kind()) || source.snippet() == null || source.snippet().isBlank()) return null;
            if (!valid.add(source.id())) return null;
        }
        return new NextTool(name, List.copyOf(valid));
    }

    record Query(String kind, String query) {}
    record Source(int id, String kind, String title, String url, String snippet, String imageUrl) {}
    record NextTool(String tool, List<Integer> sourceIds) {}
    record Section(String text, List<Integer> sourceIds,
                   @com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL) NextTool nextTool) {}
    record Answer(String status, List<Section> sections, List<Source> sources) {}
}
