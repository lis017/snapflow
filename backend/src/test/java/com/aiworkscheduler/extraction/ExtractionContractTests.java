package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.result.MockMvcResultMatchers;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.client.RestClient;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

import static org.hamcrest.Matchers.startsWith;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ExtractionContractTests {

    private static final String ROUTE = "/api/campaigns/extract";
    private static final String PROVIDER = "https://api.openai.com/v1/responses";

    private MockRestServiceServer provider;
    private MockMvc mvc;
    private String source;

    @BeforeEach
    void setup() throws IOException {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        mvc = extractionMvc(new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "fixture-model"));
        source = fixture("synthetic-message.txt").getContentAsString(StandardCharsets.UTF_8).stripTrailing();
    }

    private static MockMvc extractionMvc(OpenAiExtraction extraction) {
        var sharedAccess = org.mockito.Mockito.mock(SharedExtractionAccess.class);
        org.mockito.Mockito.when(sharedAccess.allows(org.mockito.ArgumentMatchers.any())).thenReturn(true);
        return MockMvcBuilders.standaloneSetup(new ExtractionController(extraction, null, sharedAccess, false, new PhotoRouting(extraction, sharedAccess, false, "", 0, 0, "")))
                .setCustomArgumentResolvers(new org.springframework.security.web.method.annotation.AuthenticationPrincipalArgumentResolver())
                .build();
    }

    @AfterEach
    void verifyProviderCalls() {
        org.springframework.security.core.context.SecurityContextHolder.clearContext();
        provider.verify();
    }

    @Test
    void adaptiveRouteUsesEconomyOnceAndSendsDifficultPhotoToAdvanced() throws Exception {
        configureAdaptiveRouting("economy", "");
        var json = new ObjectMapper();
        var simple = json.readTree(fixture("responses-completed.json").getInputStream());
        var body = (com.fasterxml.jackson.databind.node.ObjectNode) simple.at("/output/0/content/0");
        var draft = (com.fasterxml.jackson.databind.node.ObjectNode) json.readTree(body.path("text").asText());
        draft.putObject("reapplyDate").putNull("value").putNull("evidence");
        body.put("text", json.writeValueAsString(draft));
        var success = withSuccess(simple.toString(), MediaType.APPLICATION_JSON);
        var difficult = withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON);
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("economy")).andRespond(success);
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("economy")).andRespond(difficult);
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("advanced")).andRespond(success);
        var image = sampleImage();
        mvc.perform(multipart(ROUTE).file(image).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk()).andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value("2026-12-22"));
        mvc.perform(multipart(ROUTE).file(image).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk()).andExpect(MockMvcResultMatchers.jsonPath("$.reapplyDate.evidence").isEmpty());
    }

    @Test
    void adaptiveRetryGoesStraightToAdvanced() throws Exception {
        configureAdaptiveRouting("economy", "");
        var success = withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON);
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("advanced")).andRespond(success);
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("reanalyze", "true")).andExpect(status().isOk());
    }

    @Test
    void premiumGrantDoesNotDependOnFreeModelQualification() throws Exception {
        configureAdaptiveRouting("", "42", 0, false);
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("advanced"))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));
        mvc.perform(multipart(ROUTE).file(sampleImage())).andExpect(status().isOk());
    }

    @Test
    void unqualifiedEconomyAndClientClaimDoNotUnlockProviderAccess() throws Exception {
        configureAdaptiveRouting("old-model", "41");
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("paid", "true"))
                .andExpect(status().isServiceUnavailable());
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("reanalyze", "true"))
                .andExpect(status().isServiceUnavailable());
    }

    @Test
    void adaptiveRouteDoesNotCallAdvancedAfterProviderFailure() throws Exception {
        configureAdaptiveRouting("economy", "");
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("economy"))
                .andRespond(withStatus(HttpStatus.TOO_MANY_REQUESTS));
        mvc.perform(multipart(ROUTE).file(sampleImage())).andExpect(status().isBadGateway());
    }

    @Test
    void sameEconomyModelCannotLaunchBelowNinetyFivePercent() throws Exception {
        configureAdaptiveRouting("economy", "", 94);
        mvc.perform(multipart(ROUTE).file(sampleImage())).andExpect(status().isServiceUnavailable());
    }

    private void configureAdaptiveRouting(String qualifiedModel, String premiumAccounts) {
        configureAdaptiveRouting(qualifiedModel, premiumAccounts, 95);
    }

    @Test
    void publicAccountsCannotUseTheSharedKeyWithoutAnEntitlement() throws Exception {
        configureAdaptiveRouting("economy", "", 95, false);
        mvc.perform(multipart(ROUTE).file(sampleImage())).andExpect(status().isForbidden());
    }

    @Test
    void failedAutomaticUpgradeKeepsTheValidatedEconomyDraft() throws Exception {
        configureAdaptiveRouting("economy", "");
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("economy"))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("advanced"))
                .andRespond(withStatus(HttpStatus.TOO_MANY_REQUESTS));
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value("2026-12-22"))
                .andExpect(MockMvcResultMatchers.jsonPath("$.reapplyDate.value").isEmpty());
    }

    @Test
    void automaticUpgradeCannotEraseAValidatedField() throws Exception {
        configureAdaptiveRouting("economy", "");
        var json = new ObjectMapper();
        var lessComplete = json.readTree(fixture("responses-completed.json").getInputStream());
        var body = (com.fasterxml.jackson.databind.node.ObjectNode) lessComplete.at("/output/0/content/0");
        var draft = (com.fasterxml.jackson.databind.node.ObjectNode) json.readTree(body.path("text").asText());
        draft.putObject("visitDate").putNull("value").putNull("evidence");
        draft.putObject("reapplyDate").putNull("value").putNull("evidence");
        body.put("text", json.writeValueAsString(draft));
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("economy"))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));
        provider.expect(requestTo(PROVIDER)).andExpect(jsonPath("$.model").value("advanced"))
                .andRespond(withSuccess(lessComplete.toString(), MediaType.APPLICATION_JSON));
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("referenceDate", "2026-12-21"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.visitDate.value").value("2026-12-20"));
    }

    private void configureAdaptiveRouting(String qualifiedModel, String premiumAccounts, int correctFields) {
        configureAdaptiveRouting(qualifiedModel, premiumAccounts, correctFields, true);
    }

    private void configureAdaptiveRouting(String qualifiedModel, String premiumAccounts, int correctFields, boolean sharedAllowed) {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        var extraction = new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "text-model", "economy", "advanced");
        var sharedAccess = org.mockito.Mockito.mock(SharedExtractionAccess.class);
        org.mockito.Mockito.when(sharedAccess.allows(org.mockito.ArgumentMatchers.any())).thenReturn(sharedAllowed);
        var routing = new PhotoRouting(extraction, sharedAccess, true, qualifiedModel, correctFields, 100, premiumAccounts);
        var account = org.mockito.Mockito.mock(com.aiworkscheduler.account.AccountPrincipal.class);
        org.mockito.Mockito.when(account.id()).thenReturn(42L);
        org.springframework.security.core.context.SecurityContextHolder.getContext().setAuthentication(
                org.springframework.security.authentication.UsernamePasswordAuthenticationToken.authenticated(account, null, java.util.List.of()));
        mvc = MockMvcBuilders.standaloneSetup(new ExtractionController(extraction, null, null, false, routing))
                .setCustomArgumentResolvers(new org.springframework.security.web.method.annotation.AuthenticationPrincipalArgumentResolver())
                .build();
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
    void screenshotUsesPrimaryOnlyOnExplicitReanalysis() throws Exception {
        var image = sampleImage();
        var url = "data:image/png;base64," + java.util.Base64.getEncoder().encodeToString(image.getBytes());
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("gpt-6-luna"))
                .andExpect(jsonPath("$.reasoning.effort").value("none"))
                .andExpect(jsonPath("$.input[0].content[1].image_url").value(url))
                .andRespond(withStatus(HttpStatus.TOO_MANY_REQUESTS));
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("gpt-6-luna"))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("fixture-model"))
                .andExpect(jsonPath("$.input[0].content[0].text").value("Message reference date: 2026-12-21"))
                .andExpect(jsonPath("$.input[0].content[1].image_url").value(url))
                .andRespond(withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON));

        mvc.perform(multipart(ROUTE).file(image)).andExpect(status().isBadGateway());
        mvc.perform(multipart(ROUTE).file(image).param("referenceDate", "2026-12-21")).andExpect(status().isOk());
        mvc.perform(multipart(ROUTE).file(image).param("referenceDate", "2026-12-21").param("reanalyze", "true"))
                .andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value("2026-12-22"));
    }

    @Test
    void configuredModelOnlyChangesExplicitPhotoReanalysis() throws Exception {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        mvc = extractionMvc(new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "fixture-model",
                "gpt-6-luna", " gpt-6.2-sol "));
        var success = withSuccess(fixture("responses-completed.json"), MediaType.APPLICATION_JSON);
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("gpt-6-luna"))
                .andExpect(jsonPath("$.reasoning.effort").value("none"))
                .andRespond(success);
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("gpt-6.2-sol"))
                .andExpect(jsonPath("$.reasoning.effort").value("low"))
                .andExpect(jsonPath("$.instructions").value(org.hamcrest.Matchers.containsString("quote exactly")))
                .andRespond(success);
        provider.expect(requestTo(PROVIDER))
                .andExpect(jsonPath("$.model").value("fixture-model"))
                .andExpect(jsonPath("$.reasoning").doesNotExist())
                .andRespond(success);
        var image = sampleImage();
        mvc.perform(multipart(ROUTE).file(image)).andExpect(status().isOk());
        mvc.perform(multipart(ROUTE).file(image).param("reanalyze", "true")).andExpect(status().isOk());
        mvc.perform(multipart(ROUTE).param("text", source)).andExpect(status().isOk());
    }

    @Test
    void configuredQualityModelAlsoSupportsFirstPhotoWithYearEvidence() throws Exception {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        var json = new ObjectMapper();
        mvc = extractionMvc(new OpenAiExtraction(builder, json, "fixture-key", "fixture-model",
                "gpt-6.2-sol", "gpt-6.2-sol", true));
        var response = json.readTree(fixture("responses-completed.json").getInputStream());
        var body = (com.fasterxml.jackson.databind.node.ObjectNode) response.at("/output/0/content/0");
        var draft = (com.fasterxml.jackson.databind.node.ObjectNode) json.readTree(body.path("text").asText());
        draft.putObject("reviewDueDate").putNull("value").put("evidence", "리뷰 제출 기한: 12월 22일");
        draft.putObject("reapplyDate").putNull("value").put("evidence", "예약 마감 12월 24일");
        body.put("text", json.writeValueAsString(draft));
        for (int i = 0; i < 2; i++) {
            provider.expect(requestTo(PROVIDER))
                    .andExpect(jsonPath("$.model").value("gpt-6.2-sol"))
                    .andExpect(jsonPath("$.reasoning.effort").value("low"))
                    .andRespond(withSuccess(json.writeValueAsString(response), MediaType.APPLICATION_JSON));
        }
        draft.putObject("reviewDueDate").putNull("value").put("evidence", "리뷰 마감: 12월 15일");
        body.put("text", json.writeValueAsString(draft));
        provider.expect(requestTo(PROVIDER)).andRespond(withSuccess(json.writeValueAsString(response), MediaType.APPLICATION_JSON));
        draft.putObject("reviewDueDate").putNull("value").put("evidence", "리뷰 마감: 12월 22일");
        draft.putObject("reapplyDate").put("value", "2026-12-24").put("evidence", "재지원 가능일: 2026-12-24 또는 2027-12-24");
        body.put("text", json.writeValueAsString(draft));
        provider.expect(requestTo(PROVIDER)).andRespond(withSuccess(json.writeValueAsString(response), MediaType.APPLICATION_JSON));
        var image = sampleImage();
        mvc.perform(multipart(ROUTE).file(image)).andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.suggestedValue").value("2026-12-22"))
                .andExpect(MockMvcResultMatchers.jsonPath("$.reapplyDate.suggestedValue").doesNotExist());
        mvc.perform(multipart(ROUTE).file(image).param("reanalyze", "true")).andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.value").value(org.hamcrest.Matchers.nullValue()))
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.suggestedValue").value("2026-12-22"));
        mvc.perform(multipart(ROUTE).file(image)).andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.suggestedValue").doesNotExist());
        mvc.perform(multipart(ROUTE).file(image)).andExpect(status().isOk())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reviewDueDate.suggestedValue").doesNotExist())
                .andExpect(MockMvcResultMatchers.jsonPath("$.reapplyDate.value").value(org.hamcrest.Matchers.nullValue()));
    }

    @Test
    void invalidRequestsDoNotCallProvider() throws Exception {
        mvc.perform(multipart(ROUTE)).andExpect(status().isBadRequest());
        mvc.perform(multipart(ROUTE).param("text", source).param("reanalyze", "true"))
                .andExpect(status().isBadRequest());
        mvc.perform(multipart(ROUTE).file(sampleImage()).param("text", source)).andExpect(status().isBadRequest());
        var fakeImage = new MockMultipartFile("image", "fake.png", "image/png", new byte[]{1, 2, 3});
        mvc.perform(multipart(ROUTE).file(fakeImage)).andExpect(status().isUnsupportedMediaType());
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

    private static MockMultipartFile sampleImage() throws IOException {
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(30, 15, BufferedImage.TYPE_INT_RGB), "png", bytes);
        return new MockMultipartFile("image", "fixture.png", "image/png", bytes.toByteArray());
    }

    private static ClassPathResource fixture(String name) {
        return new ClassPathResource("extraction/" + name);
    }
}
