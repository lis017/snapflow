package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class SearchAnswerProvidersTests {
    @Test
    void rejectsModelOutputWithAnExtraJsonValue() {
        var builder = RestClient.builder();
        var http = MockRestServiceServer.bindTo(builder).build();
        var providers = new SearchAnswerProviders(new ObjectMapper(), "fixture", "fixture-model", "fixture", builder.build());
        http.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/fixture-model:generateContent"))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"[] {}"}]}}]}
                        """, MediaType.APPLICATION_JSON));
        assertThrows(org.springframework.web.client.ResourceAccessException.class, () -> providers.plan("question", null));
        http.verify();
    }

    @Test
    void answerOverrideCanBeSelectedIndependentlyOfThePlanner() {
        var builder = RestClient.builder();
        var http = MockRestServiceServer.bindTo(builder).build();
        var providers = new SearchAnswerProviders(new ObjectMapper(), "fixture", "legacy",
                "", " answer-model ", "fixture", builder.build());
        http.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/legacy:generateContent"))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"[]"}]}}]}
                        """, MediaType.APPLICATION_JSON));
        http.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/answer-model:generateContent"))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"[]"}]}}]}
                        """, MediaType.APPLICATION_JSON));
        assertEquals(0, providers.plan("question", null).size());
        assertEquals(0, providers.answer("question", null, java.util.List.of()).size());
        http.verify();
    }
    @Test
    void sendsImageOnlyToGeminiAndUsesBraveWebAndImagesContracts() {
        var builder = RestClient.builder();
        var http = MockRestServiceServer.bindTo(builder).build();
        var providers = new SearchAnswerProviders(new ObjectMapper(), "fixture", "fixture-model",
                "plan-model", " ", "fixture", builder.build());
        org.junit.jupiter.api.Assertions.assertTrue(providers.configured());
        http.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/plan-model:generateContent"))
                .andExpect(header("x-goog-api-key", "fixture"))
                .andExpect(jsonPath("$.contents[0].parts[1].inlineData.mimeType").value("image/png"))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"[]"}]}}]}
                        """, MediaType.APPLICATION_JSON));
        http.expect(requestTo("https://api.search.brave.com/res/v1/web/search?q=care%20tips&count=4&search_lang=ko&country=kr&safesearch=strict"))
                .andExpect(header("X-Subscription-Token", "fixture"))
                .andRespond(withSuccess("""
                        {"web":{"results":[{"url":"https://example.test/web","title":"Web result","description":null}]}}
                        """, MediaType.APPLICATION_JSON));
        http.expect(requestTo("https://api.search.brave.com/res/v1/images/search?q=flower&count=4&search_lang=ko&country=kr&safesearch=strict"))
                .andRespond(withSuccess("""
                        {"results":[
                          {"url":"https://example.test/source","title":"Image result","properties":{"url":"https://example.test/image.png"}},
                          {"url":"javascript:example","title":"Rejected"}
                        ]}
                        """, MediaType.APPLICATION_JSON));
        http.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/fixture-model:generateContent"))
                .andExpect(jsonPath("$.contents[0].parts[1].inlineData.data").value("AA=="))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"[]"}]}}]}
                        """, MediaType.APPLICATION_JSON));

        assertEquals(0, providers.plan("question", "data:image/png;base64,AA==").size());
        var web = providers.find(new SearchAnswer.Query("web", "care tips")).getFirst();
        assertEquals("https://example.test/web", web.url());
        assertEquals("", web.snippet());
        var image = providers.find(new SearchAnswer.Query("image", "flower"));
        assertEquals(1, image.size());
        assertEquals("https://example.test/image.png", image.getFirst().imageUrl());
        assertEquals(0, providers.answer("question", "data:image/png;base64,AA==", java.util.List.of()).size());
        http.verify();
    }
}
