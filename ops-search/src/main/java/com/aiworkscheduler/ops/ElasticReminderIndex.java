package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.locks.ReentrantLock;

@Component
class ElasticReminderIndex {
    static final String ALIAS = "snapflow-reminder-events";
    static final String INDEX = ALIAS + "-v1";
    private static final String PIT_KEEP_ALIVE = "30s";
    private static final List<Map<String, String>> ORDER = List.of(Map.of("occurredAt", "desc"), Map.of("eventId", "asc"));
    private final URI base;
    private final String authorization;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private final ReentrantLock initialization = new ReentrantLock();
    private final Duration readTimeout;
    private volatile boolean initialized;

    ElasticReminderIndex(@Value("${app.elastic.url}") URI base, @Value("${app.elastic.authorization:}") String authorization,
                         ObjectMapper json, @Value("${app.search.deadline:1s}") Duration readTimeout) {
        if (readTimeout.isZero() || readTimeout.isNegative() || readTimeout.compareTo(Duration.ofSeconds(3)) > 0) {
            throw new IllegalArgumentException("Search deadline must be positive and at most 3s");
        }
        this.base = base;
        this.authorization = authorization;
        this.json = json;
        this.readTimeout = readTimeout;
    }

    void write(ReminderDocument document) {
        initialize(0);
        var result = call("PUT", "/" + ALIAS + "/_create/" + document.eventId(), document, 0);
        if (result.statusCode() == 409) return;
        if (result.statusCode() / 100 != 2) {
            org.slf4j.LoggerFactory.getLogger(ElasticReminderIndex.class)
                    .warn("Index write failed with HTTP {}", result.statusCode());
            throw new Unavailable();
        }
    }

    boolean ready() {
        long deadline = System.nanoTime() + readTimeout.toNanos();
        try {
            initialize(deadline);
            return call("HEAD", "/" + ALIAS, null, deadline).statusCode() == 200;
        } catch (Unavailable unavailable) {
            return false;
        }
    }

    List<ReminderDocument> search(String term, String kind, int limit) {
        long deadline = System.nanoTime() + readTimeout.toNanos();
        initialize(deadline);
        var result = call("POST", "/" + ALIAS + "/_search", Map.of("query", query(term, kind),
                "size", limit, "sort", ORDER), deadline);
        var documents = new ArrayList<ReminderDocument>();
        for (var hit : hits(parse(result))) documents.add(document(hit));
        return documents;
    }

    List<ReminderDocument> snapshot(String term, String kind, int maximum, int batchSize) {
        long deadline = System.nanoTime() + readTimeout.toNanos();
        initialize(deadline);
        String pit = pitId(parse(call("POST", "/" + ALIAS + "/_pit?keep_alive=" + PIT_KEEP_ALIVE
                + "&allow_partial_search_results=false", null, deadline)), "id");
        try {
            var documents = new ArrayList<ReminderDocument>();
            var request = new HashMap<String, Object>(Map.of("query", query(term, kind), "sort", ORDER, "track_total_hits", false));
            while (true) {
                int size = Math.min(batchSize, maximum - documents.size() + 1);
                request.put("size", size);
                request.put("pit", Map.of("id", pit, "keep_alive", PIT_KEEP_ALIVE));
                var result = parse(call("POST", "/_search?allow_partial_search_results=false", request, deadline));
                pit = pitId(result, "pit_id");
                if (result.path("timed_out").asBoolean(true)) throw new Unavailable();
                var hits = hits(result);
                if (documents.size() + hits.size() > maximum) throw new SnapshotTooLarge();
                for (var hit : hits) documents.add(document(hit));
                if (hits.size() < size) return documents;
                var after = hits.get(hits.size() - 1).path("sort");
                if (!after.isArray() || after.size() != 3) throw new Unavailable();
                request.put("search_after", after);
            }
        } finally {
            closePit(pit);
        }
    }

    private void closePit(String pit) {
        try {
            requireSuccess(call("DELETE", "/_pit", Map.of("id", pit), System.nanoTime() + Duration.ofMillis(250).toNanos()));
        } catch (Unavailable cleanupFailure) {
            // Elasticsearch releases the PIT when keep_alive expires if cleanup cannot reach it.
            org.slf4j.LoggerFactory.getLogger(ElasticReminderIndex.class).debug("PIT close did not complete");
        }
    }

    private static String pitId(JsonNode response, String field) {
        var value = response.path(field);
        if (!value.isTextual() || value.asText().isBlank()) throw new Unavailable();
        return value.asText();
    }

    private static Map<String, ?> query(String term, String kind) {
        var filters = new ArrayList<Map<String, ?>>();
        if (kind != null) filters.add(Map.of("term", Map.of("kind", kind)));
        filters.add(Map.of("match", Map.of("note", term)));
        return Map.of("bool", Map.of("filter", filters));
    }

    private JsonNode parse(HttpResponse<String> result) {
        requireSuccess(result);
        try {
            return json.readTree(result.body());
        } catch (IOException malformed) {
            throw new Unavailable();
        }
    }

    private static JsonNode hits(JsonNode response) {
        var hits = response.path("hits").path("hits");
        if (!hits.isArray()) throw new Unavailable();
        return hits;
    }

    private ReminderDocument document(JsonNode hit) {
        try {
            var source = hit.path("_source");
            if (!source.isObject()) throw new Unavailable();
            return json.treeToValue(source, ReminderDocument.class);
        } catch (IOException malformed) {
            throw new Unavailable();
        }
    }

    private void initialize(long deadline) {
        if (initialized) return;
        try {
            if (deadline == 0) initialization.lockInterruptibly();
            else if (!initialization.tryLock()) throw new Unavailable();
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            throw new Unavailable();
        }
        try {
            if (initialized) return;
            var current = call("HEAD", "/" + ALIAS, null, deadline);
            if (current.statusCode() == 404) {
                var mappings = Map.of("dynamic", "strict", "properties", Map.of(
                        "eventId", Map.of("type", "keyword"), "kind", Map.of("type", "keyword"),
                        "reason", Map.of("type", "keyword"), "attempt", Map.of("type", "integer"),
                        "occurredAt", Map.of("type", "long"), "note", Map.of("type", "text")));
                var created = call("PUT", "/" + INDEX, Map.of("mappings", mappings,
                        "aliases", Map.of(ALIAS, Map.of("is_write_index", true))), deadline);
                if (created.statusCode() >= 400) requireSuccess(call("HEAD", "/" + ALIAS, null, deadline));
            } else {
                requireSuccess(current);
            }
            initialized = true;
        } finally {
            initialization.unlock();
        }
    }

    private HttpResponse<String> call(String method, String path, Object body, long deadline) {
        try {
            var builder = HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(3));
            if (!authorization.isBlank()) builder.header("Authorization", authorization);
            if (body != null) builder.header("Content-Type", "application/json");
            var request = builder.method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                    : HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body))).build();
            if (deadline == 0) return http.send(request, HttpResponse.BodyHandlers.ofString());
            long remaining = deadline - System.nanoTime();
            if (remaining <= 0) throw new Unavailable();
            var response = http.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            try {
                return response.get(remaining, TimeUnit.NANOSECONDS);
            } finally {
                if (!response.isDone()) response.cancel(true);
            }
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            throw new Unavailable();
        } catch (IOException | ExecutionException | TimeoutException connection) {
            throw new Unavailable();
        }
    }

    private static void requireSuccess(HttpResponse<?> response) {
        if (response.statusCode() / 100 != 2) throw new Unavailable();
    }

    static final class Unavailable extends RuntimeException {}
    static final class SnapshotTooLarge extends RuntimeException {}
}
