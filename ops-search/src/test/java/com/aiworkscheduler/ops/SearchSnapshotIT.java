package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;

import java.net.URI;
import java.net.InetSocketAddress;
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
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class SearchSnapshotIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private static final List<String> TERMS = List.of("roundalpha", "roundbeta", "roundgamma");
    private static final String ALIAS_PATH = "/" + ElasticReminderIndex.ALIAS;
    private static final int SIZE = 10;
    private static final String TOKEN = "snapshot-fixture";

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

    @Test
    void snapshotKeepsFirstPageViewAndClosesOnSuccessOverflowAndUpstreamFailure() throws Exception {
        try (var elastic = elastic()) {
            elastic.start();
            var base = base(elastic);
            var writer = new ElasticReminderIndex(base, "", JSON, Duration.ofSeconds(3));
            for (var term : TERMS) {
                var expected = seed(writer, base, term);
                try (var proxy = new InterleavingProxy(base, () -> churn(writer, base, term))) {
                    var api = api(proxy);
                    api.perform(get("/operations/events/snapshot").param("q", term)).andExpect(status().isUnauthorized());
                    api.perform(snapshot(term, 301)).andExpect(status().isBadRequest());
                    assertThat(proxy.searches).isZero();
                    var response = api.perform(snapshot(term, 60)).andExpect(status().isOk()).andReturn().getResponse();
                    List<String> found = new ArrayList<>();
                    for (var item : JSON.readTree(response.getContentAsString())) found.add(item.path("eventId").asText());
                    assertThat(report("pit", term, expected, found)).isEqualTo(new Difference(0, 0, 0));
                    assertThat(found).containsExactlyElementsOf(expected);
                    assertThat(proxy.searches).isEqualTo(7);
                    assertThat(proxy.contextsFreed).isEqualTo(1);
                }
                try (var proxy = new InterleavingProxy(base, () -> {})) {
                    var api = api(proxy);
                    api.perform(snapshot(term, 10)).andExpect(status().is(422)).andExpect(content().string(""));
                    assertThat(proxy.contextsFreed).isEqualTo(1);
                    proxy.failOnSearch = proxy.searches + 2;
                    api.perform(snapshot(term, 100)).andExpect(status().isServiceUnavailable()).andExpect(content().string(""));
                    assertThat(proxy.contextsFreed).isEqualTo(2);
                    System.out.println("SNAPSHOT_EVIDENCE " + JSON.writeValueAsString(Map.of("round", term,
                            "mode", "cleanup", "successClosed", 1, "overflowStatus", 422, "overflowClosed", 1,
                            "upstreamFailureStatus", 503, "upstreamFailureClosed", 1)));
                }
            }
        }
    }

    private static org.springframework.test.web.servlet.MockMvc api(InterleavingProxy proxy) {
        var index = new ElasticReminderIndex(proxy.address(), "", JSON, Duration.ofSeconds(3));
        return MockMvcBuilders.standaloneSetup(new ReminderSearchController(index, TOKEN, 2)).build();
    }

    private static org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder snapshot(String term, int limit) {
        return get("/operations/events/snapshot").param("q", term).param("kind", "VISIT")
                .param("limit", Integer.toString(limit)).header("X-Operations-Token", TOKEN);
    }

    private interface BetweenPages {
        void run() throws Exception;
    }

    private static final class InterleavingProxy implements AutoCloseable {
        private final HttpServer proxy;
        private volatile int searches;
        private volatile int contextsFreed;
        private volatile int failOnSearch;

        InterleavingProxy(URI upstream, BetweenPages betweenPages) throws Exception {
            proxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            proxy.createContext("/", exchange -> {
                try (exchange) {
                    var path = exchange.getRequestURI();
                    var method = exchange.getRequestMethod();
                    boolean search = path.getPath().equals("/_search");
                    if (search && ++searches == failOnSearch) {
                        exchange.sendResponseHeaders(500, -1);
                        return;
                    }
                    var bytes = exchange.getRequestBody().readAllBytes();
                    var request = HttpRequest.newBuilder(upstream.resolve(path)).timeout(Duration.ofSeconds(4))
                            .header("Content-Type", "application/json").method(method, bytes.length == 0
                                    ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(bytes)).build();
                    var response = HTTP.send(request, HttpResponse.BodyHandlers.ofByteArray());
                    if (search && searches == 1) betweenPages.run();
                    if (method.equals("DELETE") && path.getPath().equals("/_pit") && response.statusCode() == 200) {
                        contextsFreed += JSON.readTree(response.body()).path("num_freed").asInt();
                    }
                    boolean head = method.equals("HEAD");
                    exchange.sendResponseHeaders(response.statusCode(), head ? -1 : response.body().length);
                    if (!head) exchange.getResponseBody().write(response.body());
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                } catch (Exception failure) {
                    throw new java.io.IOException(failure);
                }
            });
            proxy.start();
        }

        URI address() {
            return URI.create("http://127.0.0.1:" + proxy.getAddress().getPort());
        }

        @Override
        public void close() {
            proxy.stop(0);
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

