package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDate;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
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
        int baselinePassed = 0;
        int routedPassed = 0;
        for (var sample : samples) {
            baselinePassed += goldMatched(baseline, sample) ? 1 : 0;
            routedPassed += goldMatched(routed, sample) ? 1 : 0;
        }
        printUsage("baseline", baselineMeters, baselinePassed, samples.size());
        printUsage("routed", routedMeters, routedPassed, samples.size());
        assertEquals(samples.size(), baselinePassed, "Check the labeled fixture against the control first");
        assertEquals(samples.size(), routedPassed, "Routing must preserve every expected draft");
    }

    private static boolean goldMatched(OpenAiExtraction extraction, ModelRoutingReplayTests.Sample sample) {
        try {
            ModelRoutingReplayTests.assertGold(sample, extraction.extract(sample.source(), null, LocalDate.of(2026, 12, 23), () -> {}));
            return true;
        } catch (AssertionError failure) {
            System.out.println("MODEL_ROUTE_LIVE_GOLD_MISMATCH " + sample.id());
            return false;
        }
    }

    private static void printUsage(String mode, SimpleMeterRegistry meters, int passed, int cases) {
        for (String tier : new String[]{"primary", "economy"}) {
            System.out.printf("MODEL_ROUTE_LIVE %s %s cases=%d/%d calls=%.0f input=%.0f cached=%.0f output=%.0f missing=%.0f%n",
                    mode, tier, passed, cases, ModelRoutingReplayTests.calls(meters, tier),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "input").counter()),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "cached_input").counter()),
                    count(meters.find("snapflow.extraction.provider.tokens").tags("tier", tier, "kind", "output").counter()),
                    count(meters.find("snapflow.extraction.provider.usage_missing").tag("tier", tier).counter()));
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
