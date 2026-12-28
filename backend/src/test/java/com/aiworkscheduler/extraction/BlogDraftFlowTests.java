package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.boot.web.client.RestClientCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.http.client.MockClientHttpResponse;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "spring.datasource.url=jdbc:h2:mem:blogdraft;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "spring.web.resources.static-locations=file:../frontend/dist/",
        "server.address=127.0.0.1",
        "account.registration.enabled=true",
        "app.blog-draft.enabled=true",
        "app.extraction.api-key=fixture-key",
        "app.extraction.daily-provider-calls-per-account=5",
        "app.reminders.scheduler-enabled=false"
})
@AutoConfigureMockMvc
class BlogDraftFlowTests {
    private static final String BODY = """
            {"styleExample":"합성 예시. 과거 달빛서점의 기록.", "visitNotes":"합성 관찰. 조용한 자리."}
            """;
    private static final String SUCCESS = """
            {"status":"completed","output":[{"type":"message","content":[{"type":"output_text",
            "text":"{\\\"title\\\":\\\"합성 제목\\\",\\\"body\\\":\\\"조용한 자리에서 [확인 필요]\\\"}"}]}]}
            """;
    private static final String REFUSAL = """
            {"status":"completed","output":[{"type":"message","content":[{"type":"refusal",
            "refusal":"fixture"}]}]}
            """;
    private static final String INCOMPLETE = """
            {"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}
            """;
    private static final String INVALID = """
            {"status":"completed","output":[{"type":"message","content":[{"type":"output_text",
            "text":"{\\\"title\\\":\\\"합성 제목\\\",\\\"body\\\":\\\"  \\\"}"}]}]}
            """;

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcClient db;
    @Autowired ResponsesStub stub;
    @LocalServerPort int port;

    @BeforeEach
    void resetStub() {
        stub.responses.clear();
        stub.requests.clear();
    }

    @Test
    void ownerOnlyValidInputsRecoverWithinSharedQuotaWithoutScheduleSideEffects() throws Exception {
        var owner = login("draft-owner@example.test");
        var stranger = login("draft-other@example.test");
        String created = mvc.perform(write(post("/api/campaigns"), owner, """
                {"name":"합성 카페","status":"SELECTED","visitDate":"2026-12-30","reviewDueDate":"2026-12-31"}
                """)).andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).path("id").asLong();
        String campaign = "/api/campaigns/" + id;
        String route = campaign + "/blog-draft";
        var before = mvc.perform(get(campaign).session(owner)).andExpect(status().isOk()).andReturn().getResponse();
        var effects = sideEffects();

        mvc.perform(write(post(route), new MockHttpSession(), BODY)).andExpect(status().isUnauthorized());
        mvc.perform(post(route).session(owner).contentType(MediaType.APPLICATION_JSON).content(BODY))
                .andExpect(status().isForbidden());
        mvc.perform(write(post(route), stranger, BODY)).andExpect(status().isNotFound());
        mvc.perform(write(post("/api/campaigns/" + Long.MAX_VALUE + "/blog-draft"), owner, BODY))
                .andExpect(status().isNotFound());
        for (String invalid : List.of("{\"visitNotes\":\"합성 메모\"}", BODY.replace("합성 예시. 과거 달빛서점의 기록.", " "),
                BODY.replace("합성 예시. 과거 달빛서점의 기록.", "가".repeat(3001)),
                BODY.replace("합성 관찰. 조용한 자리.", "가".repeat(1501)))) {
            mvc.perform(write(post(route), owner, invalid)).andExpect(status().isBadRequest());
        }
        mvc.perform(write(post(route), owner, "{malformed synthetic JSON")).andExpect(status().isBadRequest());
        assertTrue(stub.requests.isEmpty());

        stub.responses.addAll(List.of("transport", REFUSAL, INCOMPLETE, INVALID, SUCCESS));
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isBadGateway());
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isUnprocessableEntity());
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isBadGateway());
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isBadGateway());
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.title").value("합성 제목"))
                .andExpect(jsonPath("$.body").value("조용한 자리에서 [확인 필요]"));
        mvc.perform(write(post(route), owner, BODY)).andExpect(status().isTooManyRequests());
        mvc.perform(get("/api/campaigns/extract/availability").session(owner))
                .andExpect(jsonPath("$.state").value("quota_exhausted"));
        mvc.perform(get("/api/campaigns/extract/availability").session(stranger))
                .andExpect(jsonPath("$.state").value("ready"));
        assertEquals(5, stub.requests.size());
        assertTrue(stub.responses.isEmpty());

        for (JsonNode request : stub.requests) {
            assertTrue(request.path("store").isBoolean());
            assertFalse(request.path("store").booleanValue());
            assertTrue(request.path("instructions").asText().contains("only for tone"));
            assertTrue(request.path("text").path("format").path("strict").asBoolean());
            assertEquals(900, request.path("max_output_tokens").asInt());
            var input = json.readTree(request.path("input").get(0).path("content").get(0).path("text").asText());
            assertEquals("합성 예시. 과거 달빛서점의 기록.", input.path("styleExample").asText());
            assertEquals("합성 관찰. 조용한 자리.", input.path("visitNotes").asText());
            assertEquals("합성 카페", input.path("campaign").path("name").asText());
            assertEquals("2026-12-30", input.path("campaign").path("scheduledVisitDate").asText());
            assertEquals("SELECTED", input.path("campaign").path("status").asText());
            assertEquals(3, input.path("campaign").size());
        }
        mvc.perform(get(campaign).session(owner)).andExpect(status().isOk())
                .andExpect(header().string("ETag", before.getHeader("ETag")))
                .andExpect(content().json(before.getContentAsString()));
        assertEquals(effects, sideEffects());
        System.out.println("BLOG_DRAFT_HTTP anonymous=401 csrf=403 other_owner=404 missing=404 invalid=400"
                + " transport=502 refusal=422 incomplete=502 blank_output=502 retry=200 quota=429"
                + " provider_calls=5 shared_quota=true schedule_audit_reminder_delta=0");
    }

    @Test
    void mobileBrowserUsesRealServerAndSyntheticResponses() throws Exception {
        assumeTrue(Boolean.getBoolean("snapflow.blogDraft.browser"));
        stub.responses.addAll(List.of("transport", SUCCESS, SUCCESS));
        var script = Path.of("../frontend/scripts/blog-draft-acceptance.mjs").toAbsolutePath().normalize();
        var log = Path.of("target/blog-draft-mobile.log");
        var browser = new ProcessBuilder("node", script.toString(), "http://127.0.0.1:" + port)
                .redirectErrorStream(true).redirectOutput(log.toFile()).start();
        try {
            assertTrue(browser.waitFor(60, TimeUnit.SECONDS), "Mobile acceptance timed out");
            String output = Files.readString(log);
            assertEquals(0, browser.exitValue(), output);
            System.out.print(output);
        } finally {
            browser.destroyForcibly();
        }
        assertEquals(3, stub.requests.size());
        assertTrue(stub.responses.isEmpty());
    }

    private List<Integer> sideEffects() {
        return List.of(count("SELECT COUNT(*) FROM campaign"), count("SELECT COUNT(*) FROM campaign_audit"),
                count("SELECT COUNT(*) FROM email_reminder"), count("SELECT COUNT(*) FROM reminder_outbox"));
    }

    private int count(String sql) {
        return db.sql(sql).query(Integer.class).single();
    }

    private MockHttpSession login(String email) throws Exception {
        var session = new MockHttpSession();
        mvc.perform(write(post("/api/auth/register"), session, json.writeValueAsString(
                java.util.Map.of("email", email, "password", "synthetic-password")))).andExpect(status().isCreated());
        return (MockHttpSession) mvc.perform(write(post("/api/auth/login"), session, null)
                .param("email", email).param("password", "synthetic-password"))
                .andExpect(status().isNoContent()).andReturn().getRequest().getSession(false);
    }

    private MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session,
                                               String body) throws Exception {
        var token = json.readTree(mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString());
        request.session(session).header(token.path("headerName").asText(), token.path("token").asText());
        return body == null ? request : request.contentType(MediaType.APPLICATION_JSON).content(body);
    }

    static class ResponsesStub {
        final ConcurrentLinkedQueue<String> responses = new ConcurrentLinkedQueue<>();
        final ConcurrentLinkedQueue<JsonNode> requests = new ConcurrentLinkedQueue<>();
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class ProviderFixture {
        @Bean
        ResponsesStub responsesStub() {
            return new ResponsesStub();
        }

        @Bean
        RestClientCustomizer syntheticResponses(ResponsesStub stub, ObjectMapper json) {
            return builder -> builder.requestInterceptor((request, body, execution) -> {
                assertEquals(URI.create("https://api.openai.com/v1/responses"), request.getURI());
                stub.requests.add(json.readTree(body));
                String next = stub.responses.poll();
                assertNotNull(next, "Unexpected provider call");
                boolean failed = next.equals("transport");
                var response = new MockClientHttpResponse(next.getBytes(StandardCharsets.UTF_8),
                        failed ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.OK);
                response.getHeaders().setContentType(MediaType.APPLICATION_JSON);
                return response;
            });
        }
    }
}
