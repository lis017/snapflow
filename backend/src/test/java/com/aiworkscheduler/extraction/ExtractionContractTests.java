package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.method.annotation.AuthenticationPrincipalArgumentResolver;
import org.springframework.test.web.client.ExpectedCount;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.result.MockMvcResultMatchers;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.hamcrest.Matchers.startsWith;
import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ExtractionContractTests {

    private static final String ROUTE = "/api/campaigns/extract";
    private static final String PROVIDER = "https://api.openai.com/v1/responses";

    private MockRestServiceServer provider;
    private ExtractionCallQuota quota;
    private MockMvc mvc;
    private String source;
    private SimpleMeterRegistry meters;

    @BeforeEach
    void setup() throws IOException {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        quota = mock(ExtractionCallQuota.class);
        meters = new SimpleMeterRegistry();
        var account = mock(AccountPrincipal.class);
        when(account.id()).thenReturn(41L);
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(account, "fixture"));
        mvc = MockMvcBuilders.standaloneSetup(new ExtractionController(
                new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "fixture-model", "", true, meters), quota))
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver()).build();
        source = fixture("synthetic-message.txt").getContentAsString(StandardCharsets.UTF_8).stripTrailing();
    }

    @AfterEach
    void verifyProviderCalls() {
        SecurityContextHolder.clearContext();
        provider.verify();
    }

    @Test
    void availabilityReadsAccountCapacityWithoutReservingOrCallingTheProvider() throws Exception {
        when(quota.hasCapacity(41L)).thenReturn(true, false);
        mvc.perform(get(ROUTE + "/availability"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.header().string("Cache-Control", "no-store"))
                .andExpect(MockMvcResultMatchers.jsonPath("$.state").value("ready"));
        mvc.perform(get(ROUTE + "/availability"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.state").value("quota_exhausted"));
        verify(quota, times(2)).hasCapacity(41L);
        verifyNoMoreInteractions(quota);
    }

    @Test
    void disabledAvailabilityDoesNotReadTheQuota() throws Exception {
        var disabled = MockMvcBuilders.standaloneSetup(new ExtractionController(
                new OpenAiExtraction(RestClient.builder(), new ObjectMapper(), "", "fixture-model"), quota))
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver()).build();
        disabled.perform(get(ROUTE + "/availability"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.state").value("disabled"));
        verifyNoInteractions(quota);
    }

    @Test
    void textMatchesRequestAndDraftContract() throws Exception {
        provider.expect(requestTo(PROVIDER)).andExpect(method(HttpMethod.POST))
                .andExpect(header("Authorization", "Bearer fixture-key"))
                .andExpect(jsonPath("$.model").value("fixture-model"))
                .andExpect(jsonPath("$.store").value(false))
                .andExpect(jsonPath("$.text.format.strict").value(true))
                .andExpect(jsonPath("$.text.format.schema.required.length()").value(5))
                .andExpect(jsonPath("$.input[0].content[0].text").value("Message reference date: 2026-12-21"))
                .andExpect(jsonPath("$.input[0].content[1].text").value(source))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));

        mvc.perform(multipart(ROUTE).param("text", source).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.content().json(
                        fixture("draft-review.json").getContentAsString(StandardCharsets.UTF_8), true));
    }

    @Test
    void announcementDatesCannotSupportAVisitWithoutAnExplicitVisitLabel() throws Exception {
        record Scenario(String label, String announcement, String visitLine, String expectedVisit) {}
        var scenarios = List.of(
                new Scenario("선정 발표일", "선정 발표일: 2026-12-20", "", null),
                new Scenario("당첨 발표일", "당첨 발표일:\n2026-12-20", "", null),
                new Scenario("announcement alternative", "선정 발표일: 2026-12-26 또는 2026-12-20", "", null),
                new Scenario("announcement slash", "선정 발표일: 2026-12-26 / 2026-12-20", "", null),
                new Scenario("announcement range", "당첨 발표일: 2026-12-26 ~ 2026-12-20", "", null),
                new Scenario("announcement comma", "선정 발표일: 2026-12-26, 2026-12-20", "", null),
                new Scenario("announcement before another field", "선정 발표일: 2026-12-26 또는 2026-12-20 리뷰 마감일: 내일", "", null),
                new Scenario("comma before emphatic visit", "선정 발표일: 2026-12-26, 2026-12-20에 꼭 방문해 주세요.", "", "2026-12-20"),
                new Scenario("prohibited visit", "선정 발표일: 2026-12-26, 2026-12-20에 방문하시면 안 됩니다.", "", null),
                new Scenario("multiple possible visits", "선정 발표일: 2026-12-26, 2026-12-24 또는 2026-12-20에 방문해 주세요.", "", null),
                new Scenario("visit after explicit announcement list", "선정 발표일: 2026-12-26 또는 2026-12-24, 2026-12-20에 방문해 주세요.", "", "2026-12-20"),
                new Scenario("comma before visit", "선정 발표일: 2026-12-26, 2026-12-20에 방문해 주세요.", "", "2026-12-20"),
                new Scenario("shared date", "당첨발표일: 2026-12-20", "\n방문일: 2026-12-20", "2026-12-20"),
                new Scenario("distinct date", "선정발표일: 2026-12-26", "\n방문일: 2026-12-20", "2026-12-20")
        );
        var json = new ObjectMapper();
        var envelope = json.readTree(fixture("responses-completed.json").getContentAsString(StandardCharsets.UTF_8));
        var part = (ObjectNode) envelope.at("/output/0/content/0");
        var proposed = (ObjectNode) json.readTree(part.path("text").asText());
        proposed.putObject("visitDate").put("value", "2026-12-20").put("evidence", "2026-12-20");
        proposed.putObject("reapplyDate").put("value", "2026-12-30").put("evidence", "2026-12-30");
        part.put("text", proposed.toString());
        provider.expect(ExpectedCount.times(scenarios.size()), requestTo(PROVIDER))
                .andRespond(withSuccess(envelope.toString(), MediaType.APPLICATION_JSON));

        var visits = new LinkedHashMap<String, String>();
        var expectedVisits = new LinkedHashMap<String, String>();
        for (var scenario : scenarios) {
            String text = "가상 체험단 안내\n" + scenario.announcement() + scenario.visitLine()
                    + "\n리뷰 마감일: 내일\n재지원 가능일: 2026-12-30";
            var response = mvc.perform(multipart(ROUTE).param("text", text).param("referenceDate", "2026-12-21"))
                    .andExpect(status().isOk())
                    .andExpect(MockMvcResultMatchers.jsonPath("$.visitDate.evidence").value("2026-12-20"))
                    .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value("2026-12-22"))
                    .andExpect(MockMvcResultMatchers.jsonPath("$.reapplyDate.value").value("2026-12-30"))
                    .andReturn().getResponse();
            visits.put(scenario.label(), json.readTree(response.getContentAsByteArray()).at("/visitDate/value").textValue());
            expectedVisits.put(scenario.label(), scenario.expectedVisit());
        }
        assertEquals(expectedVisits, visits);
    }


    @Test
    void structuredTextReturnsTheDraftWithoutReservingAProviderCall() throws Exception {
        mvc.perform(multipart(ROUTE).param("text",
                        fixture("structured-message.txt").getContentAsString(StandardCharsets.UTF_8)))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.content().json(
                        fixture("draft-structured.json").getContentAsString(StandardCharsets.UTF_8), true));
        verifyNoInteractions(quota);
        assertEquals(1, meters.get("snapflow.extraction.structured_text").counter().count());
    }

    @Test
    void screenshotIsEncodedAndRelativeDateStaysBlankWithoutReference() throws Exception {
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.input[0].content[0].text").value("Message reference date: unknown"))
                .andExpect(jsonPath("$.input[0].content[1].type").value("input_image"))
                .andExpect(jsonPath("$.input[0].content[1].image_url").value(startsWith("data:image/png;base64,")))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));

        mvc.perform(multipart(ROUTE).file(sampleImage()))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").isEmpty())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.evidence").value("내일"));
    }

    @Test
    void imageOverrideDoesNotFallBackAndRetryUsesOnlyTheImageModel() throws Exception {
        var builder = RestClient.builder();
        var calls = MockRestServiceServer.bindTo(builder).build();
        var extraction = new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "legacy",
                "text-model", " image-model ", "economy-model", true, meters);
        var app = MockMvcBuilders.standaloneSetup(new ExtractionController(extraction, quota))
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver()).build();

        calls.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("image-model"))
                .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        calls.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("image-model"))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));

        app.perform(multipart(ROUTE).file(sampleImage())).andExpect(status().isBadGateway());
        app.perform(multipart(ROUTE).file(sampleImage()).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value("2026-12-22"));
        calls.verify();
        verify(quota, times(2)).reserve(41L);
    }

    @Test
    void textOverrideDoesNotDuplicateTheSameEconomyModelAndKeepsLocalFastPath() throws Exception {
        var builder = RestClient.builder();
        var calls = MockRestServiceServer.bindTo(builder).build();
        var extraction = new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "legacy",
                "text-model", " ", "text-model", true, meters);
        var app = MockMvcBuilders.standaloneSetup(new ExtractionController(extraction, quota))
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver()).build();
        app.perform(multipart(ROUTE).param("text",
                        fixture("structured-message.txt").getContentAsString(StandardCharsets.UTF_8)))
                .andExpect(status().isOk());
        verifyNoInteractions(quota);
        calls.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("text-model"))
                .andExpect(jsonPath("$.max_output_tokens").value(900))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));
        app.perform(multipart(ROUTE).param("text", source).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk());
        calls.verify();
        verify(quota).reserve(41L);
    }

    @Test
    void invalidRequestsDoNotCallProvider() throws Exception {
        mvc.perform(multipart(ROUTE)).andExpect(status().isBadRequest());
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("text", source)).andExpect(status().isBadRequest());
        var fakeImage = new MockMultipartFile("image", "fake.png", "image/png", new byte[]{1, 2, 3});
        mvc.perform(multipart(ROUTE).file(fakeImage)).andExpect(status().isUnsupportedMediaType());
        verifyNoInteractions(quota);
    }

    @Test
    void quotaPreventsExtraProviderRequestsAtTheHttpBoundary() throws Exception {
        var attempts = new AtomicInteger();
        doAnswer(call -> {
            if (attempts.incrementAndGet() > 3) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
            return null;
        }).when(quota).reserve(41L);
        provider.expect(ExpectedCount.times(3), requestTo(PROVIDER))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));

        for (int attempt = 0; attempt < 6; attempt++) {
            mvc.perform(multipart(ROUTE).param("text", "가상 체험단 선정 안내"))
                    .andExpect(attempt < 3 ? status().isOk() : status().isTooManyRequests());
        }
        verify(quota, times(6)).reserve(41L);
        System.out.println("EXTRACTION_QUOTA_GUARDED attempts=6 provider=3 admitted=3 denied=3");
    }

    @Test
    void refusalLeavesUserAbleToEnterDetailsManually() throws Exception {
        provider.expect(requestTo(PROVIDER))
                .andRespond(withSuccess(fixture("responses-refusal.json"), MediaType.APPLICATION_JSON));
        mvc.perform(multipart(ROUTE).param("text", source)).andExpect(status().isUnprocessableEntity());
    }

    @Test
    void upstreamFailureDoesNotEchoProviderBody() throws Exception {
        provider.expect(requestTo(PROVIDER)).andRespond(withStatus(HttpStatus.TOO_MANY_REQUESTS).body(source));
        mvc.perform(multipart(ROUTE).param("text", source)).andExpect(status().isBadGateway())
                .andExpect(MockMvcResultMatchers.content().string(""));
    }

    @Test
    void textStatusRequiresAnAffirmativeSourceClause() throws Exception {
        record Scenario(String text, String inferred, String quote, boolean keep) {}
        var scenarios = List.of(
                new Scenario("[가상 체험단] 선정 안내", "SELECTED", "선정", true),
                new Scenario("신청이 완료되었습니다.", "APPLIED", "신청", true),
                new Scenario("방문 완료", "VISITED", "방문 완료", true),
                new Scenario("리뷰 작성 완료", "REVIEW_COMPLETED", "리뷰 작성 완료", true),
                new Scenario("상태: 신청", "APPLIED", "신청", true),
                new Scenario("[가상 체험단] 선정되었습니다. 방문일은 2026-12-20입니다.", "SELECTED", "선정되었습니다.", true),
                new Scenario("선정 안내", "APPLIED", "선정", false),
                new Scenario("신청 안내", "APPLIED", "신청", false),
                new Scenario("리뷰 완료 예정", "REVIEW_COMPLETED", "리뷰 완료", false),
                new Scenario("미선정 안내", "SELECTED", "선정", false),
                new Scenario("선정되었습니다?", "SELECTED", "선정되었습니다", false),
                new Scenario("방문 완료. 리뷰 완료.", "VISITED", "방문 완료", false),
                new Scenario("선정되었습니다. 이후 선정이 취소되었습니다.", "SELECTED", "선정되었습니다", false),
                new Scenario("선정되었습니다. 이후 선정을 취소했습니다.", "SELECTED", "선정되었습니다", false),
                new Scenario("[선정 가상 체험단] 방문일: 2026-12-20", "SELECTED", "선정", false),
                new Scenario("방문 완료", "VISITED", "완료", false));
        var json = new ObjectMapper();
        for (Scenario scenario : scenarios) {
            var envelope = (ObjectNode) json.readTree(
                    fixture("responses-completed.json").getContentAsString(StandardCharsets.UTF_8));
            var part = (ObjectNode) envelope.at("/output/0/content/0");
            var fields = (ObjectNode) json.readTree(part.path("text").asText());
            fields.set("status", json.createObjectNode().put("value", scenario.inferred()).put("evidence", scenario.quote()));
            part.put("text", fields.toString());
            provider.expect(requestTo(PROVIDER)).andRespond(withSuccess(envelope.toString(), MediaType.APPLICATION_JSON));
        }
        boolean baseline = Boolean.getBoolean("extraction.status.baseline");
        for (Scenario scenario : scenarios) {
            var response = mvc.perform(multipart(ROUTE).param("text", scenario.text())).andExpect(status().isOk());
            if (baseline || scenario.keep()) {
                response.andExpect(MockMvcResultMatchers.jsonPath("$.status.value").value(scenario.inferred()));
            } else {
                response.andExpect(MockMvcResultMatchers.jsonPath("$.status.value").isEmpty())
                        .andExpect(MockMvcResultMatchers.jsonPath("$.status.evidence").value(scenario.quote()));
            }
        }
        System.out.printf("TEXT_STATUS_EVIDENCE baseline=%s valid=6/6 unsupported_filled=%d/10%n", baseline, baseline ? 10 : 0);
    }

    @Test
    void rejectedStatusMatchesTheBrowserReviewFixture() throws Exception {
        String envelope = fixture("responses-completed.json").getContentAsString(StandardCharsets.UTF_8)
                .replace("SELECTED", "APPLIED");
        provider.expect(requestTo(PROVIDER)).andRespond(withSuccess(envelope, MediaType.APPLICATION_JSON));
        mvc.perform(multipart(ROUTE).param("text", source).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.content().json(
                        fixture("draft-review-unconfirmed-status.json").getContentAsString(StandardCharsets.UTF_8), true));
    }


    @Test
    void reportsDateExtractionQualityByCriterion() throws Exception {
        var json = new ObjectMapper();
        var envelope = (ObjectNode) json.readTree(fixture("responses-completed.json").getContentAsByteArray());
        var part = (ObjectNode) envelope.at("/output/0/content/0");
        var proposed = (ObjectNode) json.readTree(part.path("text").asText());
        var swapped = proposed.deepCopy();
        swapped.set("visitDate", proposed.get("reviewDueDate"));
        swapped.set("reviewDueDate", proposed.get("visitDate"));
        var missingEvidence = proposed.deepCopy();
        ((ObjectNode) missingEvidence.get("visitDate")).remove("evidence");

        var scenarios = List.of(
                new DateQualityCase("multiple-roles", proposed, true, List.of(
                        new DateCheck("date_role", "/visitDate/value", "2026-12-20"),
                        new DateCheck("date_role", "/reviewDueDate/value", "2026-12-22"),
                        new DateCheck("source_evidence", "/visitDate/evidence", "2026년 12월 20일"),
                        new DateCheck("source_evidence", "/reapplyDate/evidence", null))),
                new DateQualityCase("swapped-roles", swapped, true, List.of(
                        new DateCheck("date_role", "/visitDate/value", null),
                        new DateCheck("date_role", "/reviewDueDate/value", null))),
                new DateQualityCase("unknown-reference", proposed, false, List.of(
                        new DateCheck("ambiguous_blank", "/reviewDueDate/value", null),
                        new DateCheck("date_role", "/visitDate/value", "2026-12-20"),
                        new DateCheck("source_evidence", "/reviewDueDate/evidence", "내일"))),
                new DateQualityCase("missing-json-key", missingEvidence, true, List.of())
        );

        for (var scenario : scenarios) {
            part.put("text", scenario.proposed().toString());
            provider.expect(requestTo(PROVIDER)).andRespond(withSuccess(envelope.toString(), MediaType.APPLICATION_JSON));
        }

        var counts = new LinkedHashMap<String, int[]>();
        var failures = new ArrayList<String>();
        for (var scenario : scenarios) {
            var request = multipart(ROUTE).param("text", source);
            if (scenario.hasReference()) request.param("referenceDate", "2026-12-21");
            var response = mvc.perform(request).andReturn().getResponse();
            boolean validInput = validDraftShape(scenario.proposed());
            boolean expectDraft = !scenario.checks().isEmpty();
            var returned = response.getStatus() == 200 ? json.readTree(response.getContentAsByteArray()) : null;
            boolean contractPass = expectDraft ? validDraftShape(returned) : response.getStatus() == 502;
            score(counts, failures, scenario.id(), "json_contract", validInput, contractPass);
            for (var check : scenario.checks()) {
                score(counts, failures, scenario.id() + check.pointer(), check.criterion(),
                        matches(scenario.proposed(), check), matches(returned, check));
            }
        }

        counts.forEach((criterion, count) -> System.out.printf(
                "DATE_QUALITY %s proposed_pass=%d/%d server_pass=%d/%d%n",
                criterion, count[0], count[2], count[1], count[2]));
        assertEquals(List.of(), failures);
        assertArrayEquals(new int[]{3, 4, 4}, counts.get("json_contract"), "JSON contract fixture");
        assertArrayEquals(new int[]{3, 5, 5}, counts.get("date_role"), "date role fixture");
        assertArrayEquals(new int[]{2, 3, 3}, counts.get("source_evidence"), "source evidence fixture");
        assertArrayEquals(new int[]{0, 1, 1}, counts.get("ambiguous_blank"), "ambiguous date fixture");
    }

    private static boolean validDraftShape(JsonNode draft) {
        return draft != null && draft.isObject() && draft.size() == Draft.FIELDS.size()
                && Draft.FIELDS.stream().map(draft::path).allMatch(field ->
                        field.isObject() && field.size() == 2
                                && textOrNull(field.path("value")) && textOrNull(field.path("evidence")));
    }

    private static boolean textOrNull(JsonNode node) {
        return node.isTextual() || node.isNull();
    }

    private static boolean matches(JsonNode draft, DateCheck check) {
        if (draft == null) return false;
        var actual = draft.at(check.pointer());
        return check.expected() == null ? actual.isNull() : check.expected().equals(actual.textValue());
    }

    private static void score(Map<String, int[]> counts, List<String> failures, String caseId,
                              String criterion, boolean proposedPass, boolean serverPass) {
        var count = counts.computeIfAbsent(criterion, ignored -> new int[3]);
        if (proposedPass) count[0]++;
        if (serverPass) count[1]++;
        else failures.add(caseId + " [" + criterion + "]");
        count[2]++;
    }

    private record DateQualityCase(String id, ObjectNode proposed, boolean hasReference, List<DateCheck> checks) {}
    private record DateCheck(String criterion, String pointer, String expected) {}

    private static MockMultipartFile sampleImage() throws IOException {
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(30, 15, BufferedImage.TYPE_INT_RGB), "png", bytes);
        return new MockMultipartFile("image", "fixture.png", "image/png", bytes.toByteArray());
    }

    private static ClassPathResource fixture(String name) {
        return new ClassPathResource("extraction/" + name);
    }
}
