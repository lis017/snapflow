package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class OperationsSearchBenchmarkIT {
    private static final int ROWS = 50_000;
    private static final int REPEATS = 25;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String[] NOTES = {
            "provider backoff retry response", "provider permanent rejected", "delivery window expired",
            "recipient policy blocked", "attempt budget exhausted", "provider accepted delivery"
    };
    private static final String[] KINDS = {"VISIT", "REVIEW", "REAPPLY"};
    private static final List<Query> QUERIES = List.of(
            new Query("provider", "VISIT"), new Query("backoff", "REVIEW"), new Query("expired", "VISIT"),
            new Query("policy", "REAPPLY"), new Query("exhausted", "REVIEW"), new Query("accepted", "VISIT"));
    record Query(String term, String kind) {}
    record Fixture(int id, String kind, String note) {}

    @Test
    void sameQueriesOverMySqlAndSearchProjection() throws Exception {
        var logPath = Path.of(System.getProperty("search.lab.output", "target/search-baseline.jsonl"));
        try (var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            mysql.start();
            String base = mysql.getJdbcUrl();
            try (var db = DriverManager.getConnection(base + (base.contains("?") ? "&" : "?") + "rewriteBatchedStatements=true",
                         mysql.getUsername(), mysql.getPassword());
                 var sql = db.createStatement(); var log = Files.newBufferedWriter(logPath)) {
                sql.execute("""
                        CREATE TABLE operator_history (
                            id INT NOT NULL PRIMARY KEY,
                            kind VARCHAR(16) NOT NULL,
                            note VARCHAR(128) NOT NULL,
                            FULLTEXT INDEX ix_note (note),
                            INDEX ix_kind_id (kind, id)
                        )
                        """);
                long start = System.nanoTime();
                db.setAutoCommit(false);
                try (var batch = db.prepareStatement("INSERT INTO operator_history VALUES (?, ?, ?)")) {
                    for (int i = 1; i <= ROWS; i++) {
                        var item = fixture(i);
                        batch.setInt(1, item.id());
                        batch.setString(2, item.kind());
                        batch.setString(3, item.note());
                        batch.addBatch();
                        if (i % 1000 == 0) {
                            batch.executeBatch();
                            db.commit();
                        }
                    }
                }
                db.setAutoCommit(true);
                emit(log, Map.of("engine", "mysql-fulltext", "rows", ROWS, "loadMs", millis(start)));
                try (var search = db.prepareStatement("""
                        SELECT id FROM operator_history
                        WHERE kind = ? AND MATCH(note) AGAINST (? IN BOOLEAN MODE)
                        ORDER BY id DESC LIMIT 50
                        """)) {
                    if (Boolean.getBoolean("search.lab.mysqlOnly")) {
                        compare(search, null, log);
                    } else {
                        try (var elastic = new GenericContainer<>("docker.elastic.co/elasticsearch/elasticsearch:8.19.0")
                                .withEnv("discovery.type", "single-node").withEnv("xpack.security.enabled", "false")
                                .withEnv("ES_JAVA_OPTS", "-Xms512m -Xmx512m").withExposedPorts(9200)
                                .waitingFor(Wait.forHttp("/_cluster/health").forStatusCode(200))
                                .withStartupTimeout(Duration.ofMinutes(2))) {
                            elastic.start();
                            var projection = new SearchStore("http://" + elastic.getHost() + ":" + elastic.getMappedPort(9200));
                            long indexed = System.nanoTime();
                            projection.seed();
                            emit(log, Map.of("engine", "elasticsearch", "rows", ROWS, "loadMs", millis(indexed)));
                            compare(search, projection, log);
                        }
                    }
                }
            }
        }
    }

    private static void compare(PreparedStatement sql, SearchStore projection, java.io.BufferedWriter log) throws Exception {
        var expected = new LinkedHashMap<Query, List<Integer>>();
        for (var q : QUERIES) {
            var ids = lookup(sql, q);
            var fixtureIds = java.util.stream.IntStream.iterate(ROWS, i -> i >= 1, i -> i - 1)
                    .mapToObj(OperationsSearchBenchmarkIT::fixture)
                    .filter(item -> item.kind().equals(q.kind()) && Arrays.asList(item.note().split(" ")).contains(q.term()))
                    .limit(50).map(Fixture::id).toList();
            assertThat(ids).containsExactlyElementsOf(fixtureIds).hasSize(50);
            if (projection != null) assertThat(projection.lookup(q)).containsExactlyElementsOf(ids);
            expected.put(q, ids);
        }
        for (int i = 0; i < 3; i++) {
            for (var q : QUERIES) {
                lookup(sql, q);
                if (projection != null) projection.lookup(q);
            }
        }
        for (int repeat = 0; repeat < REPEATS; repeat++) {
            for (int i = 0; i < QUERIES.size(); i++) {
                var query = QUERIES.get((i + repeat) % QUERIES.size());
                if (projection != null && repeat % 2 == 1) timed("elasticsearch", query, repeat, projection::lookup, expected, log);
                timed("mysql-fulltext", query, repeat, q -> lookup(sql, q), expected, log);
                if (projection != null && repeat % 2 == 0) timed("elasticsearch", query, repeat, projection::lookup, expected, log);
            }
        }
    }

    @FunctionalInterface
    interface Lookup {
        List<Integer> search(Query query) throws Exception;
    }

    private static void timed(String engine, Query query, int repeat, Lookup lookup,
                              Map<Query, List<Integer>> expected, java.io.BufferedWriter log) throws Exception {
        long start = System.nanoTime();
        var matches = lookup.search(query);
        emit(log, Map.of("engine", engine, "query", query, "repeat", repeat,
                "micros", TimeUnit.NANOSECONDS.toMicros(System.nanoTime() - start), "matches", matches.size()));
        assertThat(matches).containsExactlyElementsOf(expected.get(query));
    }

    private static final class SearchStore {
        private final String base;
        private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

        private SearchStore(String base) {
            this.base = base;
        }

        private void seed() throws Exception {
            request("PUT", "/history", JSON.writeValueAsString(Map.of(
                    "settings", Map.of("number_of_replicas", 0, "refresh_interval", "-1"),
                    "mappings", Map.of("properties", Map.of("id", Map.of("type", "integer"),
                            "note", Map.of("type", "text"), "kind", Map.of("type", "keyword"))))), "application/json");
            var buffer = new StringBuilder();
            for (int i = 1; i <= ROWS; i++) {
                buffer.append("{\"index\":{\"_id\":\"").append(i).append("\"}}\n")
                        .append(JSON.writeValueAsString(fixture(i))).append('\n');
                if (i % 1000 == 0) {
                    var reply = request("POST", "/history/_bulk", buffer.toString(), "application/x-ndjson");
                    assertThat(JSON.readTree(reply).path("errors").asBoolean(true)).isFalse();
                    buffer.setLength(0);
                }
            }
            request("POST", "/history/_refresh", "", "application/json");
        }

        private List<Integer> lookup(Query q) throws Exception {
            var term = Map.of("match", Map.of("note", q.term()));
            var kind = Map.of("term", Map.of("kind", q.kind()));
            var query = Map.of("query", Map.of("bool", Map.of("filter", List.of(term, kind))), "size", 50,
                    "sort", List.of(Map.of("id", "desc")), "_source", List.of("id"));
            var reply = request("POST", "/history/_search", JSON.writeValueAsString(query), "application/json");
            var matches = new ArrayList<Integer>();
            for (var hit : JSON.readTree(reply).path("hits").path("hits")) matches.add(hit.path("_source").path("id").asInt());
            return matches;
        }

        private String request(String method, String path, String body, String contentType) throws Exception {
            var request = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(10))
                    .header("Content-Type", contentType)
                    .method(method, body.isEmpty() ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body)).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s", method, path).isEqualTo(200);
            return response.body();
        }
    }

    private static Fixture fixture(int id) {
        return new Fixture(id, KINDS[Math.floorMod(id * 17 + id / 79, KINDS.length)],
                NOTES[Math.floorMod(id * 53 + id / 137, NOTES.length)]);
    }

    private static List<Integer> lookup(PreparedStatement sql, Query q) throws Exception {
        sql.setString(1, q.kind());
        sql.setString(2, "+" + q.term());
        try (var result = sql.executeQuery()) {
            var matches = new ArrayList<Integer>();
            while (result.next()) matches.add(result.getInt(1));
            return matches;
        }
    }

    private static long millis(long started) {
        return Duration.ofNanos(System.nanoTime() - started).toMillis();
    }

    private static void emit(java.io.BufferedWriter log, Map<String, ?> data) throws Exception {
        log.write(JSON.writeValueAsString(data));
        log.newLine();
        log.flush();
    }
}
