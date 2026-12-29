package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.mock.web.MockMultipartFile;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class ModelRoutingReplayTests {
    static final String PRIMARY = "gpt-5.4-mini-2026-03-17";
    static final String ECONOMY = "gpt-6-luna";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final LocalDate REFERENCE = LocalDate.of(2026, 12, 23);

    record Sample(String id, String source, String visit, String review, String reapply, String route) {}

    @Test
    void replayTheSameLabeledCases() throws Exception {
        for (Sample sample : samples()) {
            run(sample, false, false);
            run(sample, true, false);
            run(sample, false, true);
            run(sample, true, true);
        }
    }

    @Test
    void applicationInvitationGoesStraightToThePrimaryModel() throws Exception {
        var sample = new Sample("invitation", "[가상 체험단] 신청 안내\n방문일: 2026-12-26",
                "2026-12-26", null, null, "primary");
        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var meters = new SimpleMeterRegistry();
        expect(provider, PRIMARY, reply(sample, sample.visit(), null, null).replace("SELECTED", "APPLIED").replace("선정", "신청"));
        var result = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, ECONOMY, true, meters)
                .extract(sample.source(), null, REFERENCE, () -> {});
        provider.verify();
        assertEquals(0, calls(meters, "economy"));
        assertEquals(1, calls(meters, "primary"));
        assertNull(result.status().value());
    }

    static List<Sample> samples() {
        return List.of(
                sample("one-visit", "방문일: 2026-12-26", "2026-12-26", null, null, "economy"),
                sample("one-review", "리뷰 마감일: 2026-12-28", null, "2026-12-28", null, "economy"),
                sample("one-reapply", "재지원 가능일: 2027-01-05", null, null, "2027-01-05", "economy"),
                sample("two-dates", "방문일: 2026-12-26\n리뷰 마감일: 2026-12-28", "2026-12-26", "2026-12-28", null, "economy"),
                sample("all-three", "방문일: 2026-12-26\n리뷰 마감일: 2026-12-28\n재지원 가능일: 2027-01-05",
                        "2026-12-26", "2026-12-28", "2027-01-05", "economy"),
                sample("crlf", "방문일: 2026-12-26\r\n\r\n리뷰 마감일: 2026-12-28", "2026-12-26", "2026-12-28", null, "economy"),
                sample("korean-date", "방문일: 2026년 12월 26일", "2026-12-26", null, null, "primary"),
                sample("relative-date", "방문일: 내일", "2026-12-24", null, null, "primary"),
                sample("yearless", "방문일: 12월 26일", null, null, null, "primary"),
                sample("duplicate", "방문일: 2026-12-26\n방문일: 2026-12-27", null, null, null, "primary"),
                sample("extra-note", "방문일: 2026-12-26\n상세 요청은 추후 안내", "2026-12-26", null, null, "primary"),
                sample("bad-day", "방문일: 2026-02-30", null, null, null, "primary"),
                sample("ambiguous-role", "방문일: 2026-12-26\n예약 마감일: 2026-12-25", "2026-12-26", null, null, "primary"),
                sample("omitted-date", "방문일: 2026-12-26", "2026-12-26", null, null, "omission"),
                sample("swapped-dates", "방문일: 2026-12-26\n리뷰 마감일: 2026-12-28", "2026-12-26", "2026-12-28", null, "swapped"),
                sample("bad-envelope", "방문일: 2026-12-26", "2026-12-26", null, null, "invalid")
        );
    }

    @Test
    void structuredDraftUsesTheOriginalQuoteForEachExplicitStatus() {
        var cases = Map.of(
                "신청 완료", "APPLIED",
                "선정되었습니다!", "SELECTED",
                "방문을 완료했습니다", "VISITED",
                "리뷰 작성 완료", "REVIEW_COMPLETED"
        );
        for (var entry : cases.entrySet()) {
            String source = "[가상 체험단] " + entry.getKey() + "\n방문일: 2026-12-26";
            var draft = RoutingEvidence.fromText(source).localDraft(source, REFERENCE);
            assertNotNull(draft, entry.getKey());
            assertEquals(new Draft.Field(entry.getValue(), entry.getKey()), draft.status());
        }
        String contactInName = "[가상 team@example.test] 선정 안내\n방문일: 2026-12-26";
        assertNull(RoutingEvidence.fromText(contactInName).localDraft(contactInName, REFERENCE));
    }

    private static Sample sample(String id, String body, String visit, String review, String reapply, String route) {
        return new Sample(id, "[가상 체험단] 선정 안내\n" + body, visit, review, reapply, route);
    }

    private static void run(Sample sample, boolean routed, boolean structuredText) throws Exception {
        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var meters = new SimpleMeterRegistry();
        String normal = reply(sample, sample.visit, sample.review, sample.reapply);
        boolean local = structuredText && !sample.route.equals("primary");
        boolean usesEconomy = !local && routed && !sample.route.equals("primary");
        boolean usesPrimary = !local && (!usesEconomy || !sample.route.equals("economy"));
        if (usesEconomy) {
            var economyBody = switch (sample.route) {
                case "omission" -> reply(sample, null, null, null);
                case "swapped" -> reply(sample, sample.review, sample.visit, null);
                case "invalid" -> "{\"status\":\"completed\",\"output\":[]}";
                default -> normal;
            };
            expect(provider, ECONOMY, economyBody);
        }
        if (usesPrimary) expect(provider, PRIMARY, normal);
        var extraction = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY,
                routed ? ECONOMY : "", structuredText, meters);
        var reservations = new AtomicInteger();
        Draft result = extraction.extract(sample.source, null, REFERENCE, reservations::incrementAndGet);
        assertGold(sample, result);
        if (local) {
            assertEquals("선정 안내", result.status().evidence());
            assertEquals(new Draft.Field("가상 체험단", "가상 체험단"), result.name());
            assertEquals(sample.visit, result.visitDate().evidence());
            assertEquals(sample.review, result.reviewDueDate().evidence());
            assertEquals(sample.reapply, result.reapplyDate().evidence());
        }
        provider.verify();
        assertEquals(usesPrimary ? 1 : 0, calls(meters, "primary"), sample.id);
        assertEquals(usesEconomy ? 1 : 0, calls(meters, "economy"), sample.id);
        assertEquals((int) (calls(meters, "primary") + calls(meters, "economy")), reservations.get(), sample.id);
        System.out.printf("MODEL_ROUTE_REPLAY %s %s primary=%d economy=%d fields=5/5%n",
                (structuredText ? "structured-" : "") + (routed ? "routed" : "baseline"),
                sample.id, (int) calls(meters, "primary"), (int) calls(meters, "economy"));
    }

    static void assertGold(Sample sample, Draft result) {
        assertEquals("가상 체험단", result.name().value(), sample.id);
        assertEquals("SELECTED", result.status().value(), sample.id);
        assertEquals(sample.visit, result.visitDate().value(), sample.id);
        assertEquals(sample.review, result.reviewDueDate().value(), sample.id);
        assertEquals(sample.reapply, result.reapplyDate().value(), sample.id);
    }

    private static void expect(MockRestServiceServer provider, String model, String body) {
        var request = provider.expect(requestTo("https://api.openai.com/v1/responses"))
                .andExpect(jsonPath("$.model").value(model))
                .andExpect(jsonPath("$.store").value(false));
        if (ECONOMY.equals(model)) {
            request.andExpect(jsonPath("$.reasoning.effort").value("none"))
                    .andExpect(jsonPath("$.max_output_tokens").value(384));
        }
        request.andRespond(withSuccess(body, MediaType.APPLICATION_JSON));
    }

    static double calls(SimpleMeterRegistry meters, String tier) {
        var counter = meters.find("snapflow.extraction.provider.calls").tag("tier", tier).counter();
        return counter == null ? 0 : counter.count();
    }

    @Test
    void upstreamRateLimitAndRefusalDoNotTriggerSecondCall() {
        var sample = samples().getFirst();
        for (boolean rateLimited : List.of(true, false)) {
            var builder = RestClient.builder();
            var provider = MockRestServiceServer.bindTo(builder).build();
            var meters = new SimpleMeterRegistry();
            provider.expect(requestTo("https://api.openai.com/v1/responses")).andExpect(jsonPath("$.model").value(ECONOMY))
                    .andRespond(rateLimited ? withStatus(HttpStatus.TOO_MANY_REQUESTS)
                            : withSuccess(new ClassPathResource("extraction/responses-refusal.json"),
                            MediaType.APPLICATION_JSON));
            var extraction = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, ECONOMY, meters);
            var error = assertThrows(ResponseStatusException.class, () -> extraction.extract(sample.source, null, REFERENCE, () -> {}));
            assertEquals(rateLimited ? HttpStatus.BAD_GATEWAY : HttpStatus.UNPROCESSABLE_ENTITY, error.getStatusCode());
            assertEquals(1, calls(meters, "economy"));
            assertEquals(0, calls(meters, "primary"));
            provider.verify();
        }
    }

    @Test
    void onlyTokenLimitAmongIncompleteResponsesTriggersFallback() throws Exception {
        var sample = samples().getFirst();
        for (String reason : List.of("max_output_tokens", "content_filter")) {
            var builder = RestClient.builder();
            var provider = MockRestServiceServer.bindTo(builder).build();
            var meters = new SimpleMeterRegistry();
            expect(provider, ECONOMY, JSON.writeValueAsString(Map.of("status", "incomplete",
                    "incomplete_details", Map.of("reason", reason))));
            boolean tokenLimit = reason.equals("max_output_tokens");
            if (tokenLimit) expect(provider, PRIMARY, reply(sample, sample.visit, null, null));
            var extraction = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, ECONOMY, meters);
            if (tokenLimit) assertGold(sample, extraction.extract(sample.source, null, REFERENCE, () -> {}));
            else assertThrows(ResponseStatusException.class, () -> extraction.extract(sample.source, null, REFERENCE, () -> {}));
            assertEquals(tokenLimit ? 1 : 0, calls(meters, "primary"));
            assertEquals(1, calls(meters, "economy"));
            provider.verify();
        }
    }

    @Test
    void exhaustedQuotaStopsTheFallbackBeforeCallingItsProvider() throws Exception {
        var sample = samples().getFirst();
        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var meters = new SimpleMeterRegistry();
        expect(provider, ECONOMY, reply(sample, null, null, null));
        var extraction = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, ECONOMY, meters);
        var reservations = new AtomicInteger();
        var denial = assertThrows(ResponseStatusException.class, () ->
                extraction.extract(sample.source, null, REFERENCE, () -> {
                    if (reservations.incrementAndGet() > 1) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
                }));
        assertEquals(HttpStatus.TOO_MANY_REQUESTS, denial.getStatusCode());
        assertEquals(2, reservations.get());
        assertEquals(1, calls(meters, "economy"));
        assertEquals(0, calls(meters, "primary"));
        provider.verify();
    }

    @Test
    void imageUsesPhotoEconomyAndUsageIsCountedOnce() throws Exception {
        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var meters = new SimpleMeterRegistry();
        var sample = samples().getFirst();
        var body = (ObjectNode) JSON.readTree(reply(sample, sample.visit, null, null));
        body.putObject("usage").put("input_tokens", 100).put("output_tokens", 40)
                .putObject("input_tokens_details").put("cached_tokens", 20);
        provider.expect(requestTo("https://api.openai.com/v1/responses"))
                .andExpect(jsonPath("$.model").value("gpt-6-luna"))
                .andExpect(jsonPath("$.input[0].content[1].type").value("input_image"))
                .andRespond(withSuccess(JSON.writeValueAsString(body), MediaType.APPLICATION_JSON));
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(10, 15, BufferedImage.TYPE_INT_RGB), "png", bytes);
        var image = new MockMultipartFile("image", "sample.png", "image/png", bytes.toByteArray());
        var extraction = new OpenAiExtraction(builder, JSON, "fixture-key", PRIMARY, ECONOMY, true, meters);
        assertGold(sample, extraction.extract(null, image, REFERENCE, () -> {}));
        assertEquals(0, calls(meters, "economy"));
        assertEquals(1, calls(meters, "photo_economy"));
        assertEquals(100, meters.get("snapflow.extraction.provider.tokens").tags("tier", "photo_economy", "kind", "input").counter().count());
        assertEquals(40, meters.get("snapflow.extraction.provider.tokens").tags("tier", "photo_economy", "kind", "output").counter().count());
        assertEquals(20, meters.get("snapflow.extraction.provider.tokens").tags("tier", "photo_economy", "kind", "cached_input").counter().count());
        provider.verify();
    }

    static String reply(Sample sample, String visit, String review, String reapply) throws Exception {
        var fields = new LinkedHashMap<String, Object>();
        fields.put("name", field("가상 체험단", "가상 체험단"));
        fields.put("status", field("SELECTED", "선정"));
        String visitEvidence = switch (sample.id) {
            case "korean-date" -> "2026년 12월 26일";
            case "relative-date" -> "내일";
            default -> visit;
        };
        fields.put("visitDate", field(visit, visit == null ? null : visitEvidence));
        fields.put("reviewDueDate", field(review, review));
        fields.put("reapplyDate", field(reapply, reapply));
        return JSON.writeValueAsString(Map.of("status", "completed",
                "output", List.of(Map.of("type", "message", "content",
                        List.of(Map.of("type", "output_text", "text", JSON.writeValueAsString(fields)))))));
    }

    private static Map<String, String> field(String value, String evidence) {
        var field = new LinkedHashMap<String, String>();
        field.put("value", value);
        field.put("evidence", evidence);
        return field;
    }
}
