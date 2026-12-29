package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;

import static com.aiworkscheduler.campaign.CampaignRecommendations.Theme.REVIEW;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class DiscoverCopyTests {
    @Test
    void disallowsOtherThemesAndHonorsHourlyCallLimit() throws Exception {
        var builder = RestClient.builder();
        var server = MockRestServiceServer.bindTo(builder).build();
        var clock = Clock.fixed(Instant.EPOCH, ZoneOffset.UTC);
        var json = new ObjectMapper();
        var provider = new DiscoverCopy(json, clock, "fixture", "fixture", 1, builder.build());
        var modelText = json.writeValueAsString(Map.of("theme", "VISIT", "title", "합성", "description", "합성"));
        server.expect(requestTo("https://generativelanguage.googleapis.com/v1beta/models/fixture:generateContent"))
                .andExpect(header("x-goog-api-key", "fixture"))
                .andExpect(jsonPath("$.contents[0].parts[0].text")
                        .value(org.hamcrest.Matchers.containsString("\"theme\":\"REVIEW\"")))
                .andRespond(withSuccess("""
                        {"candidates":[{"finishReason":"STOP","content":{"parts":[
                            {"text":%s}
                        ]}}]}
                        """.formatted(json.writeValueAsString(modelText)), MediaType.APPLICATION_JSON));
        assertNull(provider.generate(REVIEW));
        assertNull(provider.generate(REVIEW));
        server.verify();
    }
}
