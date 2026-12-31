package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.List;
import java.util.Map;

@Component
class OpenRouterBlogClient {
    private static final int MAX_RESPONSE_BYTES = 128 * 1024;
    private final RestClient http;
    private final ObjectMapper json;
    private final URI exchangeUrl;
    private final URI completionUrl;

    @Autowired
    OpenRouterBlogClient(ObjectMapper json) {
        this(json, URI.create("https://openrouter.ai/api/v1/auth/keys"),
                URI.create("https://openrouter.ai/api/v1/chat/completions"));
    }

    // The test fixture uses loopback URLs. Production endpoints are fixed.
    OpenRouterBlogClient(ObjectMapper json, URI exchangeUrl, URI completionUrl) {
        this.json = json;
        this.exchangeUrl = exchangeUrl;
        this.completionUrl = completionUrl;
        var client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5))
                .followRedirects(HttpClient.Redirect.NEVER).build();
        var factory = new JdkClientHttpRequestFactory(client);
        factory.setReadTimeout(Duration.ofSeconds(30));
        this.http = RestClient.builder().requestFactory(factory).build();
    }

    String exchange(String code, String verifier) {
        var response = post(exchangeUrl, null, Map.of("code", code, "code_verifier", verifier,
                "code_challenge_method", "S256"));
        var key = response.path("key");
        if (!key.isTextual() || !key.textValue().matches("[A-Za-z0-9_-]{1,512}")) throw unavailable();
        return key.textValue();
    }

    String generate(String key, String instructions, String input, Map<String, Object> format) {
        return generate(key, instructions, input, format, false);
    }

    String generatePhoto(String key, String instructions, String reference, String image, Map<String, Object> format) {
        var input = List.of(Map.of("type", "text", "text", reference),
                Map.of("type", "image_url", "image_url", Map.of("url", image)));
        return generate(key, instructions, input, format, true);
    }

    private String generate(String key, String instructions, Object input, Map<String, Object> format, boolean photo) {
        var routing = photo ? Map.of("require_parameters", true, "zdr", true,
                "data_collection", "deny", "max_price", Map.of("prompt", 0, "completion", 0, "request", 0, "image", 0))
                : Map.of("require_parameters", true, "max_price", Map.of("prompt", 0, "completion", 0, "request", 0));
        var response = post(completionUrl, key, Map.of(
                "model", "openrouter/free",
                "provider", routing,
                "messages", List.of(Map.of("role", "system", "content", instructions),
                        Map.of("role", "user", "content", input)),
                "response_format", Map.of("type", "json_schema", "json_schema", format),
                "max_completion_tokens", 900,
                "stream", false), photo);
        var choice = response.path("choices").path(0);
        var message = choice.path("message");
        if (message.path("refusal").isTextual() || "content_filter".equals(choice.path("finish_reason").asText())) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY);
        }
        if (response.hasNonNull("error") || !"stop".equals(choice.path("finish_reason").asText())
                || !message.path("content").isTextual()) throw unavailable();
        return message.path("content").textValue();
    }

    private JsonNode post(URI url, String key, Map<String, Object> body) {
        return post(url, key, body, false);
    }

    private JsonNode post(URI url, String key, Map<String, Object> body, boolean photo) {
        try {
            return http.post().uri(url).contentType(MediaType.APPLICATION_JSON)
                    .headers(headers -> { if (key != null) headers.setBearerAuth(key); })
                    .body(body).exchange((request, response) -> {
                        int status = response.getStatusCode().value();
                        // Photo policy denials must not invalidate the shared OAuth connection.
                        if (photo && status == 403) throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY);
                        if (key != null && (status == 401 || status == 403)) {
                            throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED);
                        }
                        if (key != null && status == 429) {
                            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
                        }
                        if (status < 200 || status >= 300) throw unavailable();
                        return read(response.getBody().readNBytes(MAX_RESPONSE_BYTES + 1));
                    });
        } catch (RestClientException exception) {
            // Exception messages can include provider content. Return only our status.
            throw unavailable();
        }
    }

    private JsonNode read(byte[] body) throws IOException {
        if (body.length > MAX_RESPONSE_BYTES) throw unavailable();
        var response = json.readTree(body);
        if (response == null || !response.isObject()) throw unavailable();
        return response;
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.BAD_GATEWAY);
    }
}
