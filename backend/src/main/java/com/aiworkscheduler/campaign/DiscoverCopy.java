package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import java.net.http.HttpClient;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;

@Component
class DiscoverCopy {
    private static final String ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/";
    private final RestClient http;
    private final ObjectMapper json;
    private final Clock clock;
    private final String key;
    private final String model;
    private final int hourlyLimit;
    private long hour = Long.MIN_VALUE;
    private int calls;

    @Autowired
    DiscoverCopy(ObjectMapper json, Clock clock,
                 @Value("${app.discover.gemini-key:}") String key,
                 @Value("${app.discover.gemini-model:}") String model,
                 @Value("${app.discover.hourly-limit:0}") int hourlyLimit) {
        this(json, clock, key, model, hourlyLimit, client());
    }

    DiscoverCopy(ObjectMapper json, Clock clock, String key, String model, int hourlyLimit, RestClient http) {
        this.json = json;
        this.clock = clock;
        this.key = key;
        this.model = model;
        this.hourlyLimit = hourlyLimit;
        this.http = http;
    }

    boolean enabled() {
        return hourlyLimit > 0 && !key.isBlank() && model.matches("[A-Za-z0-9_.-]{1,100}");
    }

    private synchronized boolean reserve() {
        long current = Math.floorDiv(clock.instant().getEpochSecond(), 3600);
        if (current > hour) {
            hour = current;
            calls = 0;
        }
        if (calls >= hourlyLimit) return false;
        calls++;
        return true;
    }

    Wording generate(CampaignRecommendations.Theme theme) {
        if (!enabled() || !reserve()) return null;
        var instructions = "Write short Korean UI copy for the given schedule theme only. The input contains "
                + "the approved theme and its meaning. Do not claim any specific tasks or availability. "
                + "Return a JSON object with exactly theme, title (max 24 characters), description (max 80 characters). "
                + "Copy the theme identifier exactly.";
        var input = Map.of("theme", theme.name(), "title", theme.fallback.title(), "description", theme.fallback.description());
        var payload = Map.of(
                "systemInstruction", Map.of("parts", List.of(Map.of("text", instructions))),
                "contents", List.of(Map.of("parts", List.of(Map.of("text", json.valueToTree(input).toString())))),
                "generationConfig", Map.of("responseMimeType", "application/json", "maxOutputTokens", 256));
        return http.post().uri(ENDPOINT + model + ":generateContent").header("x-goog-api-key", key)
                .contentType(MediaType.APPLICATION_JSON).body(payload).exchange((request, response) -> {
                    if (!response.getStatusCode().is2xxSuccessful()) return null;
                    byte[] body = response.getBody().readNBytes(16_385);
                    if (body.length > 16_384) return null;
                    var candidate = json.readTree(body).path("candidates").path(0);
                    if (!"STOP".equals(candidate.path("finishReason").asText())) return null;
                    var output = json.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                            .readTree(candidate.path("content").path("parts").path(0).path("text").asText());
                    if (!output.isObject() || output.size() != 3 || !theme.name().equals(output.path("theme").asText())) {
                        return null;
                    }
                    var title = output.path("title");
                    var description = output.path("description");
                    if (!title.isTextual() || !description.isTextual()
                            || !valid(title.textValue(), 24) || !valid(description.textValue(), 80)) return null;
                    return new Wording(title.textValue().strip(), description.textValue().strip());
                });
    }

    private static boolean valid(String value, int max) {
        return !value.isBlank() && value.length() <= max && value.codePoints().noneMatch(Character::isISOControl);
    }

    private static RestClient client() {
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder().connectTimeout(Duration.ofMillis(350)).build());
        factory.setReadTimeout(Duration.ofMillis(600));
        return RestClient.builder().requestFactory(factory).build();
    }

    record Wording(String title, String description) {}
}
