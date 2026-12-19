package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class SearchSnapshotIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private static final List<String> TERMS = List.of("roundalpha", "roundbeta", "roundgamma");
    private static final String ALIAS_PATH = "/" + ElasticReminderIndex.ALIAS;
    private static final int SIZE = 10;

    @Test
    void searchAfterAloneReadsDifferentIndexViewsAcrossPages() throws Exception {
        try (var elastic = elastic()) {
            elastic.start();
            var base = base(elastic);
            var index = new ElasticReminderIndex(base, "", JSON, Duration.ofSeconds(3));
            for (var term : TERMS) {
                var expected = seed(index, base, term);
                List<String> found = new ArrayList<>();
                JsonNode after = null;
                for (int offset = 0; offset < 7; offset++) {
                    var body = new HashMap<String, Object>(Map.of("size", SIZE,
                            "sort", List.of(Map.of("occurredAt", "desc"), Map.of("eventId", "asc")),
                            "query", Map.of("bool", Map.of("filter", List.of(Map.of("term", Map.of("kind", "VISIT")),
                                    Map.of("match", Map.of("note", term)))))));
                    if (after != null) body.put("search_after", after);
                    var hits = call(base, "POST", ALIAS_PATH + "/_search", body).path("hits").path("hits");
                    for (var hit : hits) found.add(hit.path("_id").asText());
                    if (offset == 0) churn(index, base, term);
                    if (hits.size() < SIZE) break;
                    after = hits.get(hits.size() - 1).path("sort");
                }
                var diff = report("search_after", term, expected, found);
                assertThat(diff).isEqualTo(new Difference(3, 6, 0));
            }
        }
    }

    private static Difference report(String mode, String term, List<String> expected, List<String> found) throws Exception {
        var unique = new java.util.HashSet<>(found);
        var expectedSet = new java.util.HashSet<>(expected);
        int missing = (int) expected.stream().filter(id -> !unique.contains(id)).count();
        int foreign = (int) unique.stream().filter(id -> !expectedSet.contains(id)).count();
        int duplicates = found.size() - unique.size();
        System.out.println("SNAPSHOT_EVIDENCE " + JSON.writeValueAsString(Map.of("mode", mode, "round", term,
                "expected", expected.size(), "observed", found.size(), "missing", missing, "foreign", foreign,
                "duplicates", duplicates, "exactOrder", expected.equals(found))));
        return new Difference(missing, foreign, duplicates);
    }

    private record Difference(int missing, int foreign, int duplicates) {}

    private static GenericContainer<?> elastic() {
        return new GenericContainer<>("docker.elastic.co/elasticsearch/elasticsearch:8.19.0").withExposedPorts(9200)
                .withEnv("discovery.type", "single-node").withEnv("xpack.security.enabled", "false")
                .withEnv("ES_JAVA_OPTS", "-Xms512m -Xmx512m")
                .waitingFor(Wait.forHttp("/_cluster/health")).withStartupTimeout(Duration.ofMinutes(2));
    }

    private static URI base(GenericContainer<?> elastic) {
        return URI.create("http://" + elastic.getHost() + ":" + elastic.getMappedPort(9200));
    }

    private static List<String> seed(ElasticReminderIndex index, URI base, String term) throws Exception {
        List<String> expected = new ArrayList<>();
        for (int id = 0; id < 60; id++) {
            var document = document(term, "VISIT", id, 1000 - id / 2);
            index.write(document);
            expected.add(document.eventId().toString());
        }
        index.write(document(term, "REVIEW", 500, 1000));
        call(base, "POST", ALIAS_PATH + "/_refresh", null);
        return expected;
    }

    private static void churn(ElasticReminderIndex index, URI base, String term) throws Exception {
        for (int id = 15; id < 18; id++) call(base, "DELETE", ALIAS_PATH + "/_doc/" + document(term, "VISIT", id, 0).eventId(), null);
        for (int id = 0; id < 6; id++) index.write(document(term, "VISIT", 200 + id, 985 - id));
        call(base, "POST", ALIAS_PATH + "/_refresh", null);
    }

    private static ReminderDocument document(String term, String kind, int id, long timestamp) {
        return new ReminderDocument(new UUID(TERMS.indexOf(term) + 1, id), kind, "ACCEPTED", 1, timestamp, term);
    }

    private static JsonNode call(URI base, String method, String path, Object body) throws Exception {
        var request = HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(5))
                .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body))).build();
        var result = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
        assertThat(result.statusCode()).as("%s %s %s", method, path, result.body()).isBetween(200, 299);
        return JSON.readTree(result.body());
    }
}

