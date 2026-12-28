package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

import java.io.PrintStream;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;

import static org.junit.jupiter.api.Assertions.assertAll;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

// Run explicitly with -Dtest=OpenAiLiveEvaluation. The default Maven suite skips this class.
class OpenAiLiveEvaluation {

    @Test
    void syntheticText() throws Exception {
        String key = System.getenv("OPENAI_API_KEY");
        assertTrue(key != null && !key.isBlank(), "Set OPENAI_API_KEY for the explicit live evaluation");
        String model = System.getenv().getOrDefault("OPENAI_MODEL", "gpt-5.4-mini-2026-03-17");
        var client = new OpenAiExtraction(builder(), new ObjectMapper(), key, model);
        var source = new ClassPathResource("extraction/synthetic-message.txt")
                .getContentAsString(StandardCharsets.UTF_8).stripTrailing();
        Draft draft = client.extract(source, null, LocalDate.parse("2026-12-21"), () -> {});
        assertEquals("가상 체험단", draft.name().value());
        assertEquals("SELECTED", draft.status().value());
        assertEquals("2026-12-20", draft.visitDate().value());
        assertEquals("2026-12-22", draft.reviewDueDate().value());
        assertNull(draft.reapplyDate().value());
    }

    @Test
    @EnabledIfSystemProperty(named = "screenshots.live", matches = "true")
    void screenshotComparison() throws Exception {
        String key = System.getenv("OPENAI_API_KEY");
        assertTrue(key != null && !key.isBlank(), "Use an approved test-project OPENAI_API_KEY");
        assertEquals("true", System.getProperty("screenshots.budgetConfirmed"),
                "Confirm current Standard rates, project budget and remaining spend before paid requests");
        ScreenshotModelEvaluationTests.evaluateLive(builder(), key, System.out);
    }

    // Paid opt-in. Run only with an approved spending limit and a test-project API key.
    @Test
    @EnabledIfSystemProperty(named = "routing.live", matches = "true")
    void routingComparison() {
        String key = System.getenv("OPENAI_API_KEY");
        assertTrue(key != null && !key.isBlank(), "Set OPENAI_API_KEY for the explicit live evaluation");
        String primary = ModelRoutingReplayTests.PRIMARY;
        String economy = ModelRoutingReplayTests.ECONOMY;
        var replayOnlyCases = Set.of("omitted-date", "swapped-dates", "bad-envelope");
        var samples = ModelRoutingReplayTests.samples().stream()
                .filter(sample -> !replayOnlyCases.contains(sample.id()))
                .toList();
        var baselineMeters = new SimpleMeterRegistry();
        var routedMeters = new SimpleMeterRegistry();
        var baseline = new OpenAiExtraction(builder(), new ObjectMapper(), key, primary, "", baselineMeters);
        var routed = new OpenAiExtraction(builder(), new ObjectMapper(), key, primary, economy, routedMeters);
        compare(samples, baseline, routed, baselineMeters, routedMeters, System.out);
    }

    static void compare(List<ModelRoutingReplayTests.Sample> samples,
                        OpenAiExtraction baseline, OpenAiExtraction routed,
                        SimpleMeterRegistry baselineMeters, SimpleMeterRegistry routedMeters, PrintStream report) {
        assertFalse(samples.isEmpty(), "The paired evaluation needs at least one labeled case");
        var baselineCases = new ArrayList<Observation>();
        var routedCases = new ArrayList<Observation>();
        for (var sample : samples) {
            baselineCases.add(observe(baseline, sample));
            routedCases.add(observe(routed, sample));
        }

        printReport(report, "baseline", baselineCases, baselineMeters);
        printReport(report, "routed", routedCases, routedMeters);
        assertAll("Both arms must preserve every expected draft",
                () -> assertEquals(samples.size(), exactMatches(baselineCases), "baseline exact drafts"),
                () -> assertEquals(samples.size(), exactMatches(routedCases), "routed exact drafts"));
    }

    private static Observation observe(OpenAiExtraction extraction, ModelRoutingReplayTests.Sample sample) {
        long start = System.nanoTime();
        Draft draft;
        try {
            draft = extraction.extract(sample.source(), null, LocalDate.of(2026, 12, 23), () -> {});
        } catch (ResponseStatusException rejected) {
            int status = rejected.getStatusCode().value();
            if (status != HttpStatus.BAD_GATEWAY.value() && status != HttpStatus.UNPROCESSABLE_ENTITY.value()) throw rejected;
            return new Observation(sample.id(), status, System.nanoTime() - start, List.of());
        }
        return new Observation(sample.id(), HttpStatus.OK.value(), System.nanoTime() - start, List.of(
                field("name", "가상 체험단", draft.name().value()),
                field("status", "SELECTED", draft.status().value()),
                field("visitDate", sample.visit(), draft.visitDate().value()),
                field("reviewDueDate", sample.review(), draft.reviewDueDate().value()),
                field("reapplyDate", sample.reapply(), draft.reapplyDate().value())
        ));
    }

    private static FieldCheck field(String name, String expected, String actual) {
        if (Objects.equals(expected, actual)) return new FieldCheck(name, FieldOutcome.MATCH);
        if (actual == null) return new FieldCheck(name, FieldOutcome.MISSING);
        if (expected == null) return new FieldCheck(name, FieldOutcome.UNEXPECTED);
        return new FieldCheck(name, FieldOutcome.WRONG);
    }

    private static void printReport(PrintStream report, String mode, List<Observation> cases, SimpleMeterRegistry meters) {
        for (Observation observation : cases) {
            String differences = observation.fields().stream()
                    .filter(field -> field.outcome() != FieldOutcome.MATCH)
                    .map(field -> field.name() + "=" + field.outcome())
                    .collect(Collectors.joining(","));
            report.printf(Locale.ROOT, "MODEL_ROUTE_LIVE_CASE %s %s status=%d elapsed_ms=%.3f differences=%s%n",
                    mode, observation.id(), observation.status(), observation.elapsedNanos() / 1_000_000.0,
                    observation.status() != HttpStatus.OK.value() ? "unscored" : differences.isEmpty() ? "none" : differences);
        }
        long unscored = cases.stream().filter(observation -> observation.status() != HttpStatus.OK.value()).count();
        long[] elapsed = cases.stream().mapToLong(Observation::elapsedNanos).sorted().toArray();
        report.printf(Locale.ROOT,
                "MODEL_ROUTE_LIVE_SUMMARY %s exact=%d/%d unscored=%d p50_ms=%.3f p95_ms=%.3f%n",
                mode, exactMatches(cases), cases.size(), unscored, percentileMs(elapsed, 0.50), percentileMs(elapsed, 0.95));
        for (String tier : new String[]{"primary", "economy"}) {
            report.printf(Locale.ROOT,
                    "MODEL_ROUTE_LIVE_USAGE %s %s calls=%.0f input=%.0f cached=%.0f output=%.0f missing=%.0f%n",
                    mode, tier, ModelRoutingReplayTests.calls(meters, tier),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "input").counter()),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "cached_input").counter()),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "output").counter()),
                    count(meters.find("snapflow.extraction.provider.usage_missing").tag("tier", tier).counter()));
        }
    }

    private static long exactMatches(List<Observation> cases) {
        return cases.stream().filter(Observation::exact).count();
    }

    private static double percentileMs(long[] sortedElapsed, double percentile) {
        return sortedElapsed[(int) Math.ceil(sortedElapsed.length * percentile) - 1] / 1_000_000.0;
    }

    private enum FieldOutcome { MATCH, MISSING, UNEXPECTED, WRONG }

    private record FieldCheck(String name, FieldOutcome outcome) {}

    private record Observation(String id, int status, long elapsedNanos, List<FieldCheck> fields) {
        private boolean exact() {
            return status == HttpStatus.OK.value() && fields.stream().allMatch(field -> field.outcome() == FieldOutcome.MATCH);
        }
    }


    private static double count(io.micrometer.core.instrument.Counter counter) {
        return counter == null ? 0 : counter.count();
    }

    private static RestClient.Builder builder() {
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5)).build());
        factory.setReadTimeout(Duration.ofSeconds(35));
        return RestClient.builder().requestFactory(factory);
    }
}
