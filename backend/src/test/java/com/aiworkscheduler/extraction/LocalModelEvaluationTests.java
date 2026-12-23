package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.MediaType;
import org.springframework.mock.http.client.MockClientHttpRequest;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.time.LocalDate;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class LocalModelEvaluationTests {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final LocalDate REFERENCE = LocalDate.of(2026, 12, 23);
    private static final Set<String> MOCK_ONLY = Set.of("omission", "swapped", "invalid");

    @TempDir Path temporary;

    @Test
    @EnabledIfSystemProperty(named = "local.model.eval", matches = "true")
    void measureRealLocalGenerationsBeforeAndAfterDraftValidation() throws Exception {
        Path executable = fileProperty("local.model.executable");
        Path model = fileProperty("local.model.gguf");
        System.out.printf("LOCAL_MODEL_ARTIFACTS executable=%s model=%s threads=4 context=4096 temperature=0 max_new=384%n",
                fingerprint(executable), fingerprint(model));
        var samples = ModelRoutingReplayTests.samples().stream()
                .filter(sample -> !MOCK_ONLY.contains(sample.route())).toList();
        assertEquals(13, samples.size());
        int rawExact = 0;
        int guardedExact = 0;
        int prevented = 0;
        int suppressed = 0;
        int unscored = 0;

        for (var sample : samples) {
            JsonNode request = captureProductRequest(sample.source());
            JsonNode productSchema = request.at("/text/format/schema");
            JsonNode stableSchema = orderSchema(productSchema);
            assertEquals(productSchema, stableSchema, "Schema constraints changed");
            Path schema = Files.writeString(temporary.resolve("schema.json"), stableSchema.toString());
            String prompt = "<|im_start|>system\n" + request.path("instructions").asText() + "<|im_end|>\n"
                    + "<|im_start|>user\n" + request.at("/input/0/content/0/text").asText() + "\n"
                    + request.at("/input/0/content/1/text").asText() + "<|im_end|>\n"
                    + "<|im_start|>assistant\n<think>\n\n</think>\n\n";
            Path input = Files.writeString(temporary.resolve("prompt.txt"), prompt);
            long started = System.nanoTime();
            String reply;
            try {
                reply = run(executable, model, input, schema, temporary.resolve("generation.json"));
            } catch (GenerationFailure failed) {
                unscored++;
                System.out.printf("LOCAL_MODEL_CASE %s unscored=%s%n", sample.id(), failed.getMessage());
                continue;
            }
            double elapsed = (System.nanoTime() - started) / 1_000_000.0;
            System.out.printf("LOCAL_MODEL_PAIR %s prompt=%s schema=%s response=%s%n",
                    sample.id(), fingerprint(input), fingerprint(schema), fingerprint(reply));

            try {
                JsonNode raw = JSON.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(reply);
                Draft guarded = Draft.from(raw, sample.source(), REFERENCE);
                List<String> expected = Arrays.asList("가상 체험단", "SELECTED", sample.visit(), sample.review(), sample.reapply());
                List<String> after = Arrays.asList(guarded.name().value(), guarded.status().value(),
                        guarded.visitDate().value(), guarded.reviewDueDate().value(), guarded.reapplyDate().value());
                var beforeChecks = new LinkedHashMap<String, String>();
                var afterChecks = new LinkedHashMap<String, String>();
                for (int i = 0; i < Draft.FIELDS.size(); i++) {
                    String field = Draft.FIELDS.get(i);
                    String initial = raw.path(field).path("value").textValue();
                    if (initial != null) initial = initial.isBlank() ? null : initial.strip();
                    String before = verdict(expected.get(i), initial);
                    String validated = verdict(expected.get(i), after.get(i));
                    beforeChecks.put(field, before);
                    afterChecks.put(field, validated);
                    if ((before.equals("WRONG") || before.equals("UNEXPECTED")) && after.get(i) == null) prevented++;
                    if (initial != null && before.equals("MATCH") && validated.equals("MISSING")) suppressed++;
                }
                if (beforeChecks.values().stream().allMatch("MATCH"::equals)) rawExact++;
                if (afterChecks.values().stream().allMatch("MATCH"::equals)) guardedExact++;
                System.out.printf(Locale.ROOT, "LOCAL_MODEL_CASE %s elapsed_ms=%.1f raw=%s validated=%s%n",
                        sample.id(), elapsed, beforeChecks, afterChecks);
            } catch (IOException | ResponseStatusException invalid) {
                unscored++;
                System.out.printf(Locale.ROOT, "LOCAL_MODEL_CASE %s elapsed_ms=%.1f unscored=invalid_result%n",
                        sample.id(), elapsed);
            }
        }
        System.out.printf("LOCAL_MODEL_SUMMARY raw_exact=%d/%d validated_exact=%d/%d removed_bad_fields=%d removed_correct_fields=%d unscored=%d%n",
                rawExact, samples.size(), guardedExact, samples.size(), prevented, suppressed, unscored);
        assertEquals(0, unscored, "At least one generation could not be evaluated");
    }

    @Test
    void canonicalSchemaUsesRequiredPropertyOrderWithoutChangingConstraints() throws Exception {
        JsonNode first = JSON.readTree("""
                {"properties":{"evidence":{"type":["string","null"]},"value":{"enum":["A","B",null]}},
                 "required":["value","evidence"],"type":"object"}
                """);
        JsonNode second = JSON.readTree("""
                {"type":"object","required":["value","evidence"],
                 "properties":{"value":{"enum":["A","B",null]},"evidence":{"type":["string","null"]}}}
                """);
        JsonNode ordered = orderSchema(first);
        assertEquals(first, ordered);
        assertEquals(ordered.toString(), orderSchema(second).toString());
        assertEquals(List.of("value", "evidence"),
                ordered.get("properties").propertyStream().map(java.util.Map.Entry::getKey).toList());
    }

    private static JsonNode orderSchema(JsonNode node) {
        if (node.isArray()) {
            var ordered = JSON.createArrayNode();
            node.forEach(item -> ordered.add(orderSchema(item)));
            return ordered;
        }
        if (!node.isObject()) return node;
        var remaining = new TreeMap<String, JsonNode>();
        node.properties().forEach(entry -> remaining.put(entry.getKey(), entry.getValue()));
        var ordered = JSON.createObjectNode();
        remaining.forEach((key, value) -> {
            if (!key.equals("properties")) {
                ordered.set(key, orderSchema(value));
                return;
            }
            var optional = new TreeMap<String, JsonNode>();
            value.properties().forEach(entry -> optional.put(entry.getKey(), entry.getValue()));
            var properties = JSON.createObjectNode();
            for (JsonNode required : node.path("required")) {
                String name = required.textValue();
                if (optional.containsKey(name)) properties.set(name, orderSchema(optional.remove(name)));
            }
            optional.forEach((name, field) -> properties.set(name, orderSchema(field)));
            ordered.set(key, properties);
        });
        return ordered;
    }

    private static String fingerprint(Path path) throws Exception {
        var digest = MessageDigest.getInstance("SHA-256");
        try (var input = new DigestInputStream(Files.newInputStream(path), digest)) {
            input.transferTo(OutputStream.nullOutputStream());
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private static String fingerprint(String value) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(value.getBytes(StandardCharsets.UTF_8)));
    }


    private static String verdict(String expected, String actual) {
        if (Objects.equals(expected, actual)) return "MATCH";
        if (actual == null) return "MISSING";
        return expected == null ? "UNEXPECTED" : "WRONG";
    }

    private static JsonNode captureProductRequest(String source) {
        var body = new AtomicReference<JsonNode>();
        var builder = RestClient.builder();
        var stub = MockRestServiceServer.bindTo(builder).build();
        stub.expect(requestTo("https://api.openai.com/v1/responses"))
                .andExpect(request -> body.set(JSON.readTree(((MockClientHttpRequest) request).getBodyAsBytes())))
                .andRespond(withSuccess(new ClassPathResource("extraction/responses-completed.json"), MediaType.APPLICATION_JSON));
        new OpenAiExtraction(builder, JSON, "synthetic-placeholder", "local-eval")
                .extract(source, null, REFERENCE, () -> {});
        stub.verify();
        return body.get();
    }

    private static Path fileProperty(String name) {
        Path path = Path.of(System.getProperty(name, "")).normalize();
        assertTrue(path.isAbsolute() && !path.toString().startsWith("\\\\") && Files.isRegularFile(path), "Set " + name + " to a verified local file");
        return path;
    }

    private static String run(Path executable, Path model, Path input, Path schema, Path output) throws Exception {
        var builder = new ProcessBuilder(executable.toString(), "-m", model.toString(), "--offline",
                "-ngl", "0", "-t", "4", "-c", "4096", "--temp", "0", "-n", "384", "-jf", schema.toString(),
                "-f", input.toString(), "--no-conversation", "--no-display-prompt", "--color", "off");
        builder.environment().keySet().removeIf(name ->
                !Set.of("systemroot", "windir", "path", "temp", "tmp", "lang").contains(name.toLowerCase(Locale.ROOT)));
        var process = builder.redirectError(ProcessBuilder.Redirect.DISCARD).redirectOutput(output.toFile()).start();
        try {
            process.getOutputStream().close();
            if (!process.waitFor(30, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                assertTrue(process.waitFor(5, TimeUnit.SECONDS), "Local model process did not stop");
                throw new GenerationFailure("timeout");
            }
            if (process.exitValue() != 0) throw new GenerationFailure("exit_nonzero");
            return Files.readString(output, StandardCharsets.UTF_8)
                    .strip().replaceFirst("\\s+\\[end of text\\]$", "").strip();
        } finally {
            if (process.isAlive()) process.destroyForcibly();
        }
    }

    private static final class GenerationFailure extends IOException {
        private GenerationFailure(String category) {
            super(category);
        }
    }
}
