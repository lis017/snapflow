package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

import javax.imageio.ImageIO;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class ScreenshotModelEvaluationTests {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final LocalDate REFERENCE = LocalDate.of(2026, 12, 23);
    private static final Model MINI = new Model("gpt-5.4-mini-2026-03-17", 0.75, 0.075, 0.75, 4.50);
    private static final Model LUNA = new Model("gpt-6-luna", 0.10, 0.01, 0.125, 0.50);
    private static final List<Model> MODELS = List.of(MINI, LUNA);
    private static final int MAX_ESTIMATED_INPUT = 16_000;
    private static final int MAX_OUTPUT = 900;
    private static final double BUDGET_USD = 0.50;

    // Labels describe what is visible, independently of the provider replay responses.
    private static final List<Label> LABELS = List.of(
            new Label("clear", REFERENCE, "가상 한결 카페 체험단", "SELECTED",
                    "2026-12-24", "2026-12-28", "2027-01-02"),
            new Label("ambiguous", null, "가상 바다 공방 체험단", null, null, null, null),
            new Label("faint", REFERENCE, "가상 소나무 서점 체험단", "VISITED",
                    "2026-12-20", "2026-12-27", null)
    );

    static void evaluateLive(RestClient.Builder builder, String key, PrintStream report) throws IOException {
        var samples = samples();
        double plannedMaximum = checkBudget(samples);
        report.printf(Locale.ROOT, "SCREENSHOT_BUDGET calls=%d estimated_ceiling_usd=%.6f%n",
                samples.size() * MODELS.size(), plannedMaximum);
        var outcomes = evaluate(samples, sample -> builder.clone(), key, report, "live");
        assertTrue(outcomes.stream().allMatch(Observation::exact), "See SCREENSHOT_CASE for label mismatches");
        assertTrue(outcomes.stream().allMatch(o -> o.usage().costMeasured()), "Input, output or cache usage missing");
    }

    private static double checkBudget(List<Sample> samples) throws IOException {
        assertEquals(LABELS.size(), samples.size());
        for (var sample : samples) {
            var image = ImageIO.read(new ByteArrayInputStream(sample.image().getBytes()));
            assertNotNull(image);
            assertTrue(image.getWidth() <= 640 && image.getHeight() <= 360);
        }
        double estimatedCeiling = MODELS.stream().mapToDouble(model ->
                model.cost(MAX_ESTIMATED_INPUT, 0, MAX_OUTPUT, true) * samples.size()).sum();
        assertTrue(estimatedCeiling <= BUDGET_USD, "Planned evaluation exceeds its spending limit");
        return estimatedCeiling;
    }

    private static List<Sample> samples() throws IOException {
        var samples = new ArrayList<Sample>();
        for (var label : LABELS) {
            var resource = new ClassPathResource("extraction/screenshots/" + label.id() + ".png");
            samples.add(new Sample(label, new MockMultipartFile("image", label.id() + ".png",
                    "image/png", resource.getContentAsByteArray())));
        }
        return List.copyOf(samples);
    }

    private static List<Observation> evaluate(List<Sample> samples, Function<Model, RestClient.Builder> builders,
                                              String key, PrintStream report, String mode) {
        var observations = new ArrayList<Observation>();
        report.printf("SCREENSHOT_EVALUATION mode=%s samples=%d%n", mode, samples.size());
        for (var sample : samples) {
            for (var model : MODELS) {
                var meters = new SimpleMeterRegistry();
                var extraction = new OpenAiExtraction(builders.apply(model), JSON, key, MINI.id(),
                        "", model.id(), "", true, meters);
                var observation = observe(sample, model, extraction, meters);
                observations.add(observation);
                observation.print(report);
                meters.close();
            }
        }
        for (var model : MODELS) {
            var arm = observations.stream().filter(o -> o.model().equals(model)).toList();
            report.printf("SCREENSHOT_SUMMARY model=%s exact=%d/%d calls=%d unscored=%d%n", model.id(),
                    arm.stream().filter(Observation::exact).count(), samples.size(),
                    arm.stream().mapToLong(o -> o.usage().calls()).sum(),
                    arm.stream().filter(o -> o.status() != 200).count());
        }
        List<Observation> mini = observations.stream().filter(o -> o.model().equals(MINI)).toList();
        List<Observation> luna = observations.stream().filter(o -> o.model().equals(LUNA)).toList();
        boolean exact = observations.stream().allMatch(Observation::exact);
        String fewerTokens = "unmeasured";
        String lowerEstimatedCost = "unmeasured";
        if (observations.stream().allMatch(o -> o.usage().tokensMeasured())) {
            fewerTokens = Boolean.toString(totalTokens(luna) < totalTokens(mini));
        }
        if (observations.stream().allMatch(o -> o.usage().costMeasured())) {
            lowerEstimatedCost = Boolean.toString(
                    luna.stream().mapToDouble(o -> o.usage().cost(LUNA, true)).sum()
                            < mini.stream().mapToDouble(o -> o.usage().cost(MINI, false)).sum());
        }
        report.printf("SCREENSHOT_COMPARISON both_exact=%s fewer_tokens=%s lower_estimated_cost=%s%n",
                exact, fewerTokens, lowerEstimatedCost);
        return List.copyOf(observations);
    }

    private static long totalTokens(List<Observation> arm) {
        return arm.stream().mapToLong(o -> o.usage().input() + o.usage().output()).sum();
    }

    private static Observation observe(Sample sample, Model model, OpenAiExtraction extraction,
                                       SimpleMeterRegistry meters) {
        int status = 200;
        var differences = new ArrayList<String>();
        long start = System.nanoTime();
        try {
            var draft = extraction.extract(null, sample.image(), sample.label().reference(), () -> {});
            var actual = Arrays.asList(draft.name().value(), draft.status().value(), draft.visitDate().value(),
                    draft.reviewDueDate().value(), draft.reapplyDate().value());
            var expected = sample.label().values();
            for (int i = 0; i < Draft.FIELDS.size(); i++) {
                if (Objects.equals(expected.get(i), actual.get(i))) continue;
                var outcome = actual.get(i) == null ? "MISSING" : expected.get(i) == null ? "UNEXPECTED" : "WRONG";
                differences.add(Draft.FIELDS.get(i) + "=" + outcome);
            }
        } catch (ResponseStatusException failure) {
            status = failure.getStatusCode().value();
            if (status != 422 && status != 502) throw failure;
        }
        double elapsedMs = (System.nanoTime() - start) / 1_000_000.0;
        return new Observation(sample.label().id(), model, status, differences, elapsedMs, Usage.read(meters));
    }

    private record Label(String id, LocalDate reference, String name, String status, String visit,
                         String review, String reapply) {
        List<String> values() {
            return Arrays.asList(name, status, visit, review, reapply);
        }
    }

    private record Sample(Label label, MockMultipartFile image) {}

    private record Model(String id, double inputRate, double cachedRate, double maxUncachedRate, double outputRate) {
        double cost(long input, long cached, long output, boolean upper) {
            return ((input - cached) * (upper ? maxUncachedRate : inputRate) + cached * cachedRate
                    + output * outputRate) / 1_000_000.0;
        }
    }

    private record Usage(long calls, Long input, Long cached, Long output) {
        static Usage read(SimpleMeterRegistry meters) {
            return new Usage((long) meters.get("snapflow.extraction.provider.calls").tag("tier", "primary")
                    .counter().count(), tokens(meters, "input"), tokens(meters, "cached_input"), tokens(meters, "output"));
        }

        private static Long tokens(SimpleMeterRegistry meters, String kind) {
            var counter = meters.find("snapflow.extraction.provider.tokens").tags("tier", "primary", "kind", kind)
                    .counter();
            return counter == null ? null : (long) counter.count();
        }

        boolean tokensMeasured() {
            return calls == 1 && input != null && output != null;
        }

        boolean costMeasured() {
            return tokensMeasured() && cached != null;
        }

        double cost(Model model, boolean upper) {
            return model.cost(input, cached, output, upper);
        }

        private static String display(Long value) {
            return value == null ? "unmeasured" : value.toString();
        }
    }

    private record Observation(String sample, Model model, int status, List<String> differences,
                               double elapsedMs, Usage usage) {
        boolean exact() {
            return status == 200 && differences.isEmpty();
        }

        void print(PrintStream report) {
            String cost = usage.costMeasured() ? String.format(Locale.ROOT, "%.6f..%.6f",
                    usage.cost(model, false), usage.cost(model, true)) : "unmeasured";
            report.printf(Locale.ROOT, "SCREENSHOT_CASE model=%s case=%s status=%d differences=%s elapsed_ms=%.3f "
                            + "calls=%d input=%s cached=%s output=%s estimated_usd=%s%n",
                    model.id(), sample, status, status != 200 ? "unscored" : exact() ? "none" : String.join(",", differences),
                    elapsedMs, usage.calls(), Usage.display(usage.input()), Usage.display(usage.cached()),
                    Usage.display(usage.output()), cost);
        }
    }

    @Test
    void replaysExactAndIncorrectDraftsAndContinuesAfterProviderFailure() throws Exception {
        var samples = samples();
        assertEquals(0.0555, checkBudget(samples), 0.000001);
        var miniBuilder = RestClient.builder();
        var lunaBuilder = RestClient.builder();
        var mini = MockRestServiceServer.bindTo(miniBuilder).build();
        var luna = MockRestServiceServer.bindTo(lunaBuilder).build();
        for (var sample : samples) {
            var label = sample.label();
            expect(mini, MINI, sample).andRespond(withSuccess(reply(label, false, true), MediaType.APPLICATION_JSON));
            var candidate = expect(luna, LUNA, sample);
            if (label.id().equals("clear")) {
                candidate.andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE).body("unreported upstream body"));
            } else {
                candidate.andRespond(withSuccess(reply(label, label.id().equals("ambiguous"), false),
                        MediaType.APPLICATION_JSON));
            }
        }
        var outcomes = evaluate(samples, model -> model.equals(MINI) ? miniBuilder : lunaBuilder,
                "fixture-key", System.out, "mock");
        mini.verify();
        luna.verify();
        assertEquals(3, outcomes.stream().filter(o -> o.model().equals(MINI) && o.exact()).count());
        assertEquals(502, outcomes.get(1).status());
        assertNull(outcomes.get(1).usage().input());
        assertEquals(List.of("name=MISSING", "status=UNEXPECTED", "visitDate=UNEXPECTED"),
                outcomes.get(3).differences());
        assertTrue(outcomes.get(3).usage().tokensMeasured());
        assertFalse(outcomes.get(3).usage().costMeasured());
        assertEquals(1200L, outcomes.get(3).usage().input());
        assertNull(outcomes.get(3).usage().cached());
        assertTrue(outcomes.get(5).exact());
        assertEquals(0L, outcomes.getFirst().usage().cached());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void reportsPriceAndTokenChangesSeparately(boolean candidateCacheReported) throws Exception {
        var sample = samples().getFirst();
        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        for (var model : MODELS) {
            expect(provider, model, sample).andRespond(withSuccess(
                    reply(sample.label(), false, model.equals(MINI) || candidateCacheReported),
                    MediaType.APPLICATION_JSON));
        }
        var output = new java.io.ByteArrayOutputStream();
        evaluate(List.of(sample), model -> builder, "fixture-key", new PrintStream(output), "mock");
        provider.verify();
        assertTrue(output.toString(java.nio.charset.StandardCharsets.UTF_8)
                .contains("both_exact=true fewer_tokens=false lower_estimated_cost="
                        + (candidateCacheReported ? "true" : "unmeasured")));
    }

    private static org.springframework.test.web.client.ResponseActions expect(MockRestServiceServer provider, Model model,
                                                                              Sample sample) {
        return provider.expect(requestTo("https://api.openai.com/v1/responses"))
                .andExpect(jsonPath("$.model").value(model.id()))
                .andExpect(jsonPath("$.max_output_tokens").value(MAX_OUTPUT))
                .andExpect(jsonPath("$.store").value(false))
                .andExpect(jsonPath("$.text.format.strict").value(true))
                .andExpect(jsonPath("$.input[0].content[0].text").value("Message reference date: "
                        + (sample.label().reference() == null ? "unknown" : sample.label().reference())))
                .andExpect(jsonPath("$.input[0].content[1].detail").value("high"))
                .andExpect(jsonPath("$.input[0].content[1].image_url").value(Screenshot.dataUrl(sample.image())));
    }

    private static String reply(Label label, boolean inaccurate, boolean cachedPresent) {
        var values = label.values();
        if (inaccurate) {
            // The fake relative value is rejected by server validation. The invented ISO quote survives.
            values = Arrays.asList(null, "APPLIED", "2026-12-24", "2026-12-24", null);
        }
        var draft = JSON.createObjectNode();
        for (int i = 0; i < Draft.FIELDS.size(); i++) {
            var field = draft.putObject(Draft.FIELDS.get(i)).put("value", values.get(i));
            String quote = switch (i) {
                case 1 -> inaccurate ? "신청" : "VISITED".equals(label.status()) ? "방문 완료" : "선정";
                case 3 -> inaccurate ? "내일" : values.get(i);
                default -> values.get(i);
            };
            field.put("evidence", values.get(i) == null ? null : quote);
        }
        var envelope = JSON.createObjectNode().put("status", "completed");
        envelope.putArray("output").addObject().put("type", "message").putArray("content")
                .addObject().put("type", "output_text").put("text", draft.toString());
        var usage = envelope.putObject("usage").put("input_tokens", 1200).put("output_tokens", 120);
        if (cachedPresent) usage.putObject("input_tokens_details").put("cached_tokens", 0);
        return envelope.toString();
    }
}
