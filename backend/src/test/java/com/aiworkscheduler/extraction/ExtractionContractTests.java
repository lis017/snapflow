package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.concurrent.atomic.AtomicInteger;

import static org.hamcrest.Matchers.startsWith;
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

    @BeforeEach
    void setup() throws IOException {
        var builder = RestClient.builder();
        provider = MockRestServiceServer.bindTo(builder).build();
        quota = mock(ExtractionCallQuota.class);
        var account = mock(AccountPrincipal.class);
        when(account.id()).thenReturn(41L);
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(account, "fixture"));
        mvc = MockMvcBuilders.standaloneSetup(new ExtractionController(
                new OpenAiExtraction(builder, new ObjectMapper(), "fixture-key", "fixture-model"), quota))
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

    private static MockMultipartFile sampleImage() throws IOException {
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(30, 15, BufferedImage.TYPE_INT_RGB), "png", bytes);
        return new MockMultipartFile("image", "fixture.png", "image/png", bytes.toByteArray());
    }

    private static ClassPathResource fixture(String name) {
        return new ClassPathResource("extraction/" + name);
    }
}
