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
import java.util.List;
import java.util.Map;

@Component
class ElasticReminderIndex {
    static final String ALIAS = "snapflow-reminder-events";
    static final String INDEX = ALIAS + "-v1";
    private final URI base;
    private final String authorization;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
    private volatile boolean initialized;

    ElasticReminderIndex(@Value("${app.elastic.url}") URI base, @Value("${app.elastic.authorization:}") String authorization,
                         ObjectMapper json) {
        this.base = base;
        this.authorization = authorization;
        this.json = json;
    }

    void write(ReminderDocument document) {
        initialize();
        var result = call("PUT", "/" + ALIAS + "/_create/" + document.eventId(), document);
        if (result.statusCode() == 409) return;
        if (result.statusCode() / 100 != 2) {
            org.slf4j.LoggerFactory.getLogger(ElasticReminderIndex.class)
                    .warn("Index write failed with HTTP {}", result.statusCode());
            throw new Unavailable();
        }
    }

    boolean ready() {
        try {
            initialize();
            return call("HEAD", "/" + ALIAS, null).statusCode() == 200;
        } catch (Unavailable unavailable) {
            return false;
        }
    }

    List<ReminderDocument> search(String term, String kind, int limit) {
        initialize();
        var filters = new ArrayList<Map<String, ?>>();
        if (kind != null) filters.add(Map.of("term", Map.of("kind", kind)));
        filters.add(Map.of("match", Map.of("note", term)));
        var result = call("POST", "/" + ALIAS + "/_search", Map.of("query", Map.of("bool", Map.of("filter", filters)),
                "size", limit, "sort", List.of(Map.of("occurredAt", "desc"), Map.of("eventId", "asc"))));
        requireSuccess(result);
        try {
            JsonNode hits = json.readTree(result.body()).path("hits").path("hits");
            if (!hits.isArray()) throw new Unavailable();
            var documents = new ArrayList<ReminderDocument>();
            for (var hit : hits) documents.add(json.treeToValue(hit.path("_source"), ReminderDocument.class));
            return documents;
        } catch (IOException malformed) {
            throw new Unavailable();
        }
    }

    private synchronized void initialize() {
        if (initialized) return;
        var current = call("HEAD", "/" + ALIAS, null);
        if (current.statusCode() == 404) {
            var mappings = Map.of("dynamic", "strict", "properties", Map.of(
                    "eventId", Map.of("type", "keyword"), "kind", Map.of("type", "keyword"),
                    "reason", Map.of("type", "keyword"), "attempt", Map.of("type", "integer"),
                    "occurredAt", Map.of("type", "long"), "note", Map.of("type", "text")));
            var created = call("PUT", "/" + INDEX, Map.of("mappings", mappings,
                    "aliases", Map.of(ALIAS, Map.of("is_write_index", true))));
            if (created.statusCode() >= 400) requireSuccess(call("HEAD", "/" + ALIAS, null));
        } else {
            requireSuccess(current);
        }
        initialized = true;
    }

    private HttpResponse<String> call(String method, String path, Object body) {
        try {
            var request = HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(3));
            if (!authorization.isBlank()) request.header("Authorization", authorization);
            if (body != null) request.header("Content-Type", "application/json");
            return http.send(request.method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                    : HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body))).build(),
                    HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            throw new Unavailable();
        } catch (IOException connection) {
            throw new Unavailable();
        }
    }

    private static void requireSuccess(HttpResponse<?> response) {
        if (response.statusCode() / 100 != 2) throw new Unavailable();
    }

    static final class Unavailable extends RuntimeException {}
}
