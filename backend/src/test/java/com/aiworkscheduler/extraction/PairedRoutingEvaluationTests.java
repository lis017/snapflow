package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.opentest4j.MultipleFailuresError;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

import static com.aiworkscheduler.extraction.ModelRoutingReplayTests.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.jsonPath;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class PairedRoutingEvaluationTests {
    private static final String RESPONSES = "https://api.openai.com/v1/responses";
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void retainsBothArmsAfterProviderFailuresAndFailsTheGateAtTheEnd() throws Exception {
        var corpus = samples();
        var first = corpus.get(0);
        var twoDates = corpus.get(3);
        var expectedOnlyVisit = new Sample(twoDates.id(), twoDates.source(), twoDates.visit(), null, null, twoDates.route());
        var finalCase = corpus.get(4);
        var baseline = arm(false);
        var routed = arm(true);

        baseline.provider().expect(requestTo(RESPONSES)).andExpect(jsonPath("$.model").value(PRIMARY))
                .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE).body("private provider error fixture"));
        var missingVisit = reply(twoDates, null, twoDates.review(), null).replace("SELECTED", "APPLIED").replace("가상 체험단", "가상");
        success(baseline, PRIMARY, withUsage(missingVisit));
        success(baseline, PRIMARY, withUsage(reply(finalCase, finalCase.visit(), finalCase.review(), finalCase.reapply())));

        success(routed, ECONOMY, """
                {"status":"completed","output":[{"type":"message","content":[
                  {"type":"refusal","refusal":"private refusal fixture"}
                ]}]}
                """);
        success(routed, ECONOMY, withUsage(reply(twoDates, twoDates.visit(), twoDates.review(), null)));
        success(routed, ECONOMY, withUsage(reply(finalCase, finalCase.visit(), finalCase.review(), finalCase.reapply())));

        var buffer = new ByteArrayOutputStream();
        var failure = assertThrows(MultipleFailuresError.class,
                comparison(List.of(first, expectedOnlyVisit, finalCase), baseline, routed, buffer));
        assertEquals(2, failure.getFailures().size());
        baseline.provider().verify();
        routed.provider().verify();

        String report = buffer.toString(StandardCharsets.UTF_8);
        assertTrue(report.matches("(?s).*baseline one-visit status=502 elapsed_ms=[0-9.]+ differences=unscored.*"));
        assertTrue(report.matches("(?s).*routed one-visit status=422 elapsed_ms=[0-9.]+ differences=unscored.*"));
        assertTrue(report.contains("differences=name=WRONG,status=MISSING,visitDate=MISSING,reviewDueDate=UNEXPECTED"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_CASE baseline all-three status=200"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_CASE routed all-three status=200"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_SUMMARY baseline exact=1/3 unscored=1"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_SUMMARY routed exact=1/3 unscored=1"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_USAGE baseline primary calls=3 input=200 cached=40 output=80 missing=1"));
        assertTrue(report.contains("MODEL_ROUTE_LIVE_USAGE routed economy calls=3 input=200 cached=40 output=80 missing=1"));
        assertFalse(report.contains("private provider error fixture"));
        assertFalse(report.contains("private refusal fixture"));
        assertFalse(report.contains(first.source()));
        assertFalse(report.contains("fixture-key"));
        System.out.println("EVAL_AFTER paired_cases=3 logical_baseline_attempted=3 logical_routed_attempted=3 completed_summaries=2");
    }

    @Test
    void allExactPassesKeepingThePairedGate() throws Throwable {
        var sample = samples().getFirst();
        var baseline = arm(false);
        var routed = arm(true);
        String reply = withUsage(reply(sample, sample.visit(), null, null));
        success(baseline, PRIMARY, reply);
        success(routed, ECONOMY, reply);
        var buffer = new ByteArrayOutputStream();
        comparison(List.of(sample), baseline, routed, buffer).execute();
        baseline.provider().verify();
        routed.provider().verify();
        assertTrue(buffer.toString(StandardCharsets.UTF_8).contains("routed exact=1/1 unscored=0"));
    }

    @Test
    void missingConfigurationStillAbortsBeforeTheOtherArm() {
        var baselineMeters = new SimpleMeterRegistry();
        var unconfigured = new OpenAiExtraction(RestClient.builder(), JSON, "", PRIMARY, "", baselineMeters);
        var routed = arm(true);
        var buffer = new ByteArrayOutputStream();
        var exception = assertThrows(ResponseStatusException.class, comparison(List.of(samples().getFirst()),
                new Arm(unconfigured, null, baselineMeters), routed, buffer));
        assertEquals(503, exception.getStatusCode().value());
        assertEquals(0, calls(routed.meters(), "economy"));
        assertEquals(0, buffer.size());
    }

    private static Executable comparison(List<Sample> samples, Arm baseline, Arm routed, ByteArrayOutputStream buffer) {
        return () -> OpenAiLiveEvaluation.compare(samples, baseline.extraction(), routed.extraction(),
                baseline.meters(), routed.meters(), new PrintStream(buffer, true, StandardCharsets.UTF_8));
    }

    private static Arm arm(boolean routed) {
        var builder = RestClient.builder();
        var mock = MockRestServiceServer.bindTo(builder).build();
        var meters = new SimpleMeterRegistry();
        return new Arm(new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, routed ? ECONOMY : "", meters),
                mock, meters);
    }

    private static void success(Arm arm, String model, String response) {
        arm.provider().expect(requestTo(RESPONSES)).andExpect(jsonPath("$.model").value(model))
                .andRespond(withSuccess(response, MediaType.APPLICATION_JSON));
    }

    private static String withUsage(String body) throws Exception {
        var envelope = (ObjectNode) JSON.readTree(body);
        envelope.putObject("usage").put("input_tokens", 100).put("output_tokens", 40)
                .putObject("input_tokens_details").put("cached_tokens", 20);
        return envelope.toString();
    }

    private record Arm(OpenAiExtraction extraction, MockRestServiceServer provider, SimpleMeterRegistry meters) {}
}
