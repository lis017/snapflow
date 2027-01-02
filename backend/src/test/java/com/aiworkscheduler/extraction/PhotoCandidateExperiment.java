package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.client.BufferingClientHttpRequestFactory;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.multipart.MultipartFile;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.InputStream;
import java.net.http.HttpClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/** Runs only on named synthetic images with a pre-written answer key. */
final class PhotoCandidateExperiment {
    private static final int MIN_PHOTOS = 20;
    private static final double MAX_ESTIMATED_COST = 0.15;
    private static final double NEXT_CALL_RESERVE = 0.02;
    private static final Model SOL = new Model("gpt-6.2-sol", 2, 0.10, 10);
    private static final List<Model> CANDIDATES = List.of(
            new Model("gpt-6.1-terra", 1, 0.05, 5),
            new Model("gpt-5.4-mini", 0.75, 0.075, 4.50));

    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("A synthetic fixture directory is required");
        var json = new ObjectMapper();
        Path dir = Path.of(args[0]);
        var fixtures = readFixtures(dir, json);
        String key = System.getenv("OPENAI_API_KEY");
        if (key == null || key.isBlank()) throw new IllegalStateException("An existing OpenAI project credential is required");
        var budget = new Budget();
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build());
        factory.setReadTimeout(Duration.ofSeconds(35));
        var client = RestClient.builder().requestFactory(new BufferingClientHttpRequestFactory(factory))
                .requestInterceptor((request, body, execution) -> {
                    if (budget.spent + NEXT_CALL_RESERVE > MAX_ESTIMATED_COST) {
                        budget.stopped = true;
                        throw new IllegalStateException("No budget for another provider call");
                    }
                    String modelId = json.readTree(body).required("model").asText();
                    Model model = modelId.equals(SOL.id()) ? SOL : CANDIDATES.stream()
                            .filter(candidate -> candidate.id().equals(modelId)).findFirst().orElseThrow();
                    budget.awaitingUsage = true;
                    var response = execution.execute(request, body);
                    if (response.getStatusCode().is2xxSuccessful()) {
                        JsonNode tokens = json.readTree(response.getBody()).path("usage");
                        if (tokens.path("input_tokens").isIntegralNumber() && tokens.path("output_tokens").isIntegralNumber()) {
                            long in = tokens.path("input_tokens").asLong();
                            long cache = tokens.path("input_tokens_details").path("cached_tokens").asLong();
                            long out = tokens.path("output_tokens").asLong();
                            budget.calls.add(new Usage(in, cache, out));
                            budget.spent += model.cost(in, cache, out);
                            budget.awaitingUsage = false;
                        }
                    } else if (response.getStatusCode().value() == 404
                            && "model_not_found".equals(json.readTree(response.getBody()).path("error").path("code").asText())) {
                        budget.unavailableModel = true;
                        budget.awaitingUsage = false;
                    }
                    return response;
                });
        Result baseline = measure(SOL, fixtures, client, json, key, budget);
        if (baseline.completed() != fixtures.size()) {
            System.out.println("NEXT stop-for-incomplete-baseline");
            return;
        }
        for (var model : CANDIDATES) {
            Result result = measure(model, fixtures, client, json, key, budget);
            if (qualifies(result, baseline, fixtures.size())) {
                System.out.println("NEXT selected-for-independent-validation " + model.id());
                return;
            }
            if (budget.stopped) {
                System.out.println("NEXT confirmation-required-after-cost-limit");
                return;
            }
            System.out.println(result.completed() == fixtures.size()
                    ? "NEXT reject-and-continue " + model.id()
                    : "NEXT incomplete-and-continue " + model.id());
        }
        System.out.println("NEXT confirmation-required");
    }

    static boolean qualifies(Result candidate, Result baseline, int photos) {
        return photos >= MIN_PHOTOS && candidate.completed() == photos && baseline.completed() == photos
                && PhotoRouting.meetsFreeQuality(candidate.correct(), photos * Draft.FIELDS.size())
                && candidate.wrong() <= baseline.wrong() && candidate.cost() < baseline.cost();
    }

    private static List<Fixture> readFixtures(Path dir, ObjectMapper json) throws Exception {
        var gold = json.readTree(dir.resolve("gold.json").toFile());
        List<Fixture> list = new ArrayList<>();
        if (!gold.isArray()) throw new IllegalArgumentException("The fixture answer key must be an array");
        Set<String> normalizedDigests = new HashSet<>();
        for (var row : gold) {
            String file = row.required("file").asText();
            if (!file.matches("case-[0-9]{2}\\.png") || !validGold(row.required("values"))) {
                throw new IllegalArgumentException("Invalid synthetic fixture");
            }
            byte[] bytes = Files.readAllBytes(dir.resolve(file));
            String digest = digest(bytes);
            if (!digest.equalsIgnoreCase(row.required("sha256").asText())) {
                throw new IllegalArgumentException("Image hash mismatch");
            }
            var image = new Image(file, bytes);
            String normalizedDigest = providerInputDigest(file, bytes);
            if (!normalizedDigests.add(normalizedDigest)) throw new IllegalArgumentException("Repeated provider input");
            list.add(new Fixture(image, row.required("values")));
        }
        if (list.size() < MIN_PHOTOS) throw new IllegalArgumentException("At least 20 distinct photos are required");
        return list;
    }

    static String providerInputDigest(String filename, byte[] bytes) throws Exception {
        byte[] normalized = Screenshot.dataUrl(new Image(filename, bytes)).getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        return digest(normalized);
    }

    static String digest(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    static boolean validGold(JsonNode row) {
        if (!row.isArray() || row.size() != Draft.FIELDS.size()) return false;
        for (var field : row) {
            if (!field.isNull() && !field.isTextual()) return false;
        }
        return true;
    }

    private static Result measure(Model model, List<Fixture> fixtures, RestClient.Builder client, ObjectMapper json,
                                  String key, Budget budget) {
        int correct = 0, wrong = 0, completed = 0;
        long input = 0, cached = 0, output = 0;
        boolean advancedBaseline = model.equals(SOL);
        var extraction = new OpenAiExtraction(client.clone(), json, key, model.id(), model.id(), SOL.id(), false);
        double initialSpend = budget.spent;
        var reference = LocalDate.parse("2027-01-10");
        for (var fixture : fixtures) {
            budget.calls.clear();
            budget.unavailableModel = false;
            Draft draft = null;
            try {
                draft = advancedBaseline ? extraction.extract(null, fixture.image(), reference, true)
                        : extraction.extractAdaptivePhoto(fixture.image(), reference, false, model.id());
            } catch (RuntimeException error) {
                System.out.printf("UNAVAILABLE %s %s%n", model.id(), error.getClass().getSimpleName());
            }
            if (budget.awaitingUsage) {
                throw new IllegalStateException("Provider usage missing; no further requests");
            }
            for (Usage call : budget.calls) {
                input += call.input();
                cached += call.cached();
                output += call.output();
            }
            if (draft == null || budget.stopped || budget.unavailableModel) break;
            completed++;
            String[] values = {draft.name().value(), draft.status().value(), draft.visitDate().value(),
                    draft.reviewDueDate().value(), draft.reapplyDate().value()};
            for (int index = 0; index < values.length; index++) {
                if (Objects.equals(values[index], fixture.gold().get(index).asText(null))) correct++;
                else if (values[index] != null) wrong++;
            }
        }
        double cost = budget.spent - initialSpend;
        System.out.printf(java.util.Locale.ROOT,
                "RESULT %s completed=%d correct=%d wrong=%d input=%d cached=%d output=%d estimatedUSD=%.8f%n",
                model.id(), completed, correct, wrong, input, cached, output, cost);
        return new Result(completed, correct, wrong, cost);
    }

    private static final class Budget {
        private final List<Usage> calls = new ArrayList<>();
        private double spent;
        private boolean awaitingUsage;
        private boolean unavailableModel;
        private boolean stopped;
    }

    private record Usage(long input, long cached, long output) {}
    record Result(int completed, int correct, int wrong, double cost) {}
    private record Fixture(Image image, JsonNode gold) {}
    private record Model(String id, double inputPrice, double cachedPrice, double outputPrice) {
        double cost(long input, long cached, long output) {
            return ((input - cached) * inputPrice + cached * cachedPrice + output * outputPrice) / 1_000_000;
        }
    }
    private record Image(String filename, byte[] bytes) implements MultipartFile {
        public String getName() { return "image"; }
        public String getOriginalFilename() { return filename; }
        public String getContentType() { return "image/png"; }
        public boolean isEmpty() { return bytes.length == 0; }
        public long getSize() { return bytes.length; }
        public byte[] getBytes() { return bytes; }
        public InputStream getInputStream() { return new ByteArrayInputStream(bytes); }
        public void transferTo(File file) throws java.io.IOException { Files.write(file.toPath(), bytes); }
    }
}
