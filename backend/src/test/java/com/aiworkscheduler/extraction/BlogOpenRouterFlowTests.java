package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.boot.web.client.RestClientCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.util.UriComponentsBuilder;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.Map;
import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "spring.datasource.url=jdbc:h2:mem:blogrouter;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "spring.web.resources.static-locations=file:../frontend/dist/",
        "server.address=127.0.0.1",
        "server.servlet.session.cookie.secure=true",
        "account.registration.enabled=true",
        "app.blog-draft.enabled=true",
        "app.blog-draft.openrouter.enabled=true",
        "app.extraction.openrouter-photo.enabled=true",
        "app.blog-draft.openrouter.callback-url=https://snapflow.example.test" + BlogOpenRouterSession.CALLBACK,
        "app.extraction.api-key=fixture-openai",
        "app.extraction.daily-provider-calls-per-account=1",
        "app.reminders.scheduler-enabled=false"
})
@AutoConfigureMockMvc
class BlogOpenRouterFlowTests {
    private static final String ROOT = "/api/campaigns/blog-draft/";
    private static final String CONNECTION = ROOT + "openrouter";
    private static final String CALLBACK = BlogOpenRouterSession.CALLBACK;
    private static final String KEY = "fixture-account-credential-only";
    private static final String BODY = """
            {"styleExample":"합성 문체 예시","visitNotes":"합성 방문 메모"}
            """;
    private static final String SUCCESS = """
            {"choices":[{"finish_reason":"stop","message":{"content":"{\\"title\\":\\"합성 제목\\",\\"body\\":\\"합성 본문\\"}"}}]}
            """;
    private static final String CONNECTED = "/#blog-openrouter-connected";
    private static final String FAILED = "/#blog-openrouter-error";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired ProviderFixture provider;
    @Autowired TestClock clock;
    @LocalServerPort int port;

    @BeforeEach
    void reset() {
        provider.responses.clear();
        provider.calls.clear();
        clock.now = Instant.parse("2026-12-28T07:00:00Z");
    }

    @Test
    void connectedOwnerGeneratesThenDisconnectsWithoutTouchingSharedQuota() throws Exception {
        var owner = login("router-normal@example.test");
        String draft = createDraftRoute(owner);
        mvc.perform(get(ROOT + "availability").session(owner)).andExpect(status().isOk())
                .andExpect(jsonPath("$.enabled").value(true)).andExpect(jsonPath("$.openRouter").value(true))
                .andExpect(jsonPath("$.connected").value(false));
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isPreconditionFailed());
        assertTrue(provider.calls.isEmpty());

        var authorization = authorize(owner);
        provider.responses.add(successfulExchange());
        finish(owner, authorization.get("state"), CONNECTED);
        var exchange = provider.calls.remove();
        assertEquals("/auth/keys", exchange.path());
        assertNull(exchange.authorization());
        assertEquals("fixture-code", exchange.body().path("code").asText());
        assertEquals("S256", exchange.body().path("code_challenge_method").asText());
        String verifier = exchange.body().path("code_verifier").asText();
        assertEquals(43, verifier.length());
        assertEquals(authorization.get("code_challenge"), Base64.getUrlEncoder().withoutPadding()
                .encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII))));

        provider.responses.add(new Reply(200, SUCCESS));
        var response = mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.title").value("합성 제목")).andReturn().getResponse();
        assertFalse(response.getContentAsString().contains(KEY));
        var generate = provider.calls.remove();
        assertEquals("/chat/completions", generate.path());
        assertEquals("Bearer " + KEY, generate.authorization());
        assertEquals("openrouter/free", generate.body().path("model").asText());
        assertFalse(generate.body().has("models"));
        assertEquals(json.readTree("{\"prompt\":0,\"completion\":0,\"request\":0}"),
                generate.body().at("/provider/max_price"));
        assertTrue(generate.body().at("/provider/require_parameters").asBoolean());
        assertTrue(generate.body().at("/response_format/json_schema/strict").asBoolean());
        var input = json.readTree(generate.body().at("/messages/1/content").asText());
        assertEquals("합성 방문 메모", input.path("visitNotes").asText());
        assertEquals("합성 일정", input.at("/campaign/name").asText());

        mvc.perform(write(delete(CONNECTION), owner, null)).andExpect(status().isNoContent());
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isPreconditionFailed());
        mvc.perform(get(ROOT + "availability").session(owner)).andExpect(jsonPath("$.connected").value(false));
        mvc.perform(get("/api/campaigns/extract/availability").session(owner))
                .andExpect(jsonPath("$.state").value("ready"));
        assertTrue(provider.calls.isEmpty());
        assertTrue(provider.responses.isEmpty());
    }

    @Test
    void photoUsesConnectedAccountAndNeverFallsBackAfterProviderFailure() throws Exception {
        var owner = login("router-photo@example.test");
        var route = "/api/campaigns/extract";
        var pixels = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(30, 15,
                java.awt.image.BufferedImage.TYPE_INT_RGB), "png", pixels);
        var photo = new org.springframework.mock.web.MockMultipartFile("image", "fixture.png",
                "image/png", pixels.toByteArray());

        mvc.perform(write(multipart(route).file(photo).param("provider", "openrouter").param("openRouterPhotoConsent", "true"), owner, null))
                .andExpect(status().isPreconditionFailed());
        assertTrue(provider.calls.isEmpty());
        var authorization = authorize(owner);
        provider.responses.add(successfulExchange());
        finish(owner, authorization.get("state"), CONNECTED);
        provider.calls.remove();
        mvc.perform(get(route + "/availability").session(owner))
                .andExpect(jsonPath("$.openRouterConnected").value(true));

        mvc.perform(write(multipart(route).file(photo).param("provider", "openrouter"), owner, null))
                .andExpect(status().isBadRequest());
        assertTrue(provider.calls.isEmpty());

        provider.responses.add(photoResponse());
        mvc.perform(write(multipart(route).file(photo).param("provider", "openrouter").param("openRouterPhotoConsent", "true"), owner, null))
                .andExpect(status().isOk()).andExpect(jsonPath("$.name.value").value("Synthetic campaign"));
        var call = provider.calls.remove();
        assertEquals("Bearer " + KEY, call.authorization());
        assertEquals("openrouter/free", call.body().path("model").asText());
        assertEquals(0, call.body().at("/provider/max_price/image").asInt(-1));
        assertTrue(call.body().at("/provider/zdr").asBoolean());
        assertEquals("image_url", call.body().at("/messages/1/content/1/type").asText());

        provider.responses.add(new Reply(403, "{}"));
        mvc.perform(write(multipart(route).file(photo).param("provider", "openrouter").param("openRouterPhotoConsent", "true"), owner, null))
                .andExpect(status().isUnprocessableEntity());
        provider.calls.remove();
        mvc.perform(get(route + "/availability").session(owner))
                .andExpect(jsonPath("$.openRouterConnected").value(true));

        provider.responses.add(new Reply(429, "{}"));
        mvc.perform(write(multipart(route).file(photo).param("provider", "openrouter").param("openRouterPhotoConsent", "true"), owner, null))
                .andExpect(status().isTooManyRequests());
        assertEquals("Bearer " + KEY, provider.calls.remove().authorization());
        assertTrue(provider.calls.isEmpty());
        mvc.perform(get(route + "/availability").session(owner)).andExpect(jsonPath("$.state").value("ready"));
        mvc.perform(write(multipart(route).param("text", "Synthetic campaign").param("provider", "openrouter").param("openRouterPhotoConsent", "true"), owner, null))
                .andExpect(status().isBadRequest());
        assertTrue(provider.calls.isEmpty());
    }

    @Test
    void expiredPhotoApprovalReturnsToPhotoWithoutExchangingCode() throws Exception {
        var owner = login("router-photo-expired@example.test");
        var response = mvc.perform(write(post(CONNECTION).param("photo", "true"), owner, null))
                .andExpect(status().isOk()).andReturn().getResponse();
        var url = URI.create(json.readTree(response.getContentAsString()).path("url").asText());
        String state = UriComponentsBuilder.fromUri(url).build(true).getQueryParams().getFirst("state");
        clock.now = clock.now.plus(Duration.ofMinutes(6));
        finish(owner, state, "/#photo-openrouter-error");
        assertTrue(provider.calls.isEmpty());
    }

    @Test
    void stateIsAccountBoundExpiringAndSingleUseAndWritesRequireCsrf() throws Exception {
        var owner = login("router-state@example.test");
        var stranger = login("router-other@example.test");
        assertNotEquals(owner.getId(), stranger.getId());
        mvc.perform(get(CALLBACK)).andExpect(status().isUnauthorized());
        mvc.perform(post(CONNECTION).session(owner)).andExpect(status().isForbidden());
        mvc.perform(delete(CONNECTION).session(owner)).andExpect(status().isForbidden());
        mvc.perform(write(post(createDraftRoute(owner)), stranger, BODY)).andExpect(status().isNotFound());

        String state = authorize(owner).get("state");
        finish(stranger, state, FAILED);
        var otherAccountContext = stranger.getAttribute("SPRING_SECURITY_CONTEXT");
        var ownerContext = owner.getAttribute("SPRING_SECURITY_CONTEXT");
        owner.setAttribute("SPRING_SECURITY_CONTEXT", otherAccountContext);
        finish(owner, state, FAILED);
        owner.setAttribute("SPRING_SECURITY_CONTEXT", ownerContext);
        finish(owner, "A".repeat(43), FAILED);
        mvc.perform(get(CALLBACK).session(owner).param("state", state, state).param("code", "fixture-code"))
                .andExpect(redirectedUrl(FAILED));
        assertTrue(provider.calls.isEmpty());

        clock.advance(Duration.ofMinutes(5));
        finish(owner, state, FAILED);
        assertTrue(provider.calls.isEmpty());
        String fresh = authorize(owner).get("state");
        provider.responses.add(successfulExchange());
        finish(owner, fresh, CONNECTED);
        finish(owner, fresh, FAILED);
        assertEquals(1, provider.calls.size());
        clock.advance(Duration.ofMinutes(30));
        mvc.perform(get(ROOT + "availability").session(owner)).andExpect(jsonPath("$.connected").value(false));
        mvc.perform(write(post(createDraftRoute(owner)), owner, BODY)).andExpect(status().isPreconditionFailed());
        assertEquals(1, provider.calls.size());
    }

    @Test
    void failuresDoNotForwardSecretsOrFallBackAndCanRecover() throws Exception {
        var owner = login("router-recovery@example.test");
        String draft = createDraftRoute(owner);
        String first = authorize(owner).get("state");
        provider.responses.add(new Reply(307, ""));
        finish(owner, first, FAILED);
        finish(owner, first, FAILED);
        assertEquals("/auth/keys", provider.calls.remove().path());
        assertTrue(provider.calls.isEmpty());

        provider.responses.add(successfulExchange());
        finish(owner, authorize(owner).get("state"), CONNECTED);
        provider.calls.clear();
        for (int status : new int[]{307, 429, 503, 200}) {
            provider.responses.add(new Reply(status, "{\"error\":\"" + KEY + "\"}"));
            var failed = mvc.perform(write(post(draft), owner, BODY))
                    .andExpect(status().is(status == 429 ? 429 : 502)).andReturn().getResponse();
            assertFalse(failed.getContentAsString().contains(KEY));
        }
        provider.responses.add(new Reply(200, SUCCESS.replace("합성 제목", KEY)));
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isBadGateway());
        provider.responses.add(new Reply(200, SUCCESS));
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isOk());
        provider.responses.add(new Reply(401, ""));
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isPreconditionFailed());
        mvc.perform(write(post(draft), owner, BODY)).andExpect(status().isPreconditionFailed());
        assertEquals(7, provider.calls.size());
        assertTrue(provider.calls.stream().allMatch(call -> call.path().equals("/chat/completions")));
        mvc.perform(get("/api/campaigns/extract/availability").session(owner))
                .andExpect(jsonPath("$.state").value("ready"));
        assertTrue(provider.responses.isEmpty());
    }

    @Test
    void mobileBrowserConnectsGeneratesAndDisconnectsThroughRealAppHttp() throws Exception {
        assumeTrue(Boolean.getBoolean("snapflow.blogDraft.browser"));
        provider.responses.add(successfulExchange());
        provider.responses.add(new Reply(200, SUCCESS));
        provider.responses.add(successfulExchange());
        provider.responses.add(successfulExchange());
        provider.responses.add(successfulExchange());
        provider.responses.add(new Reply(429, "{}"));
        provider.responses.add(photoResponse());
        var script = Path.of("../frontend/scripts/blog-openrouter-acceptance.mjs").toAbsolutePath();
        var log = Path.of("target/blog-openrouter-mobile.log");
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
        assertEquals(7, provider.calls.size());
        assertTrue(provider.responses.isEmpty());
    }

    private Reply photoResponse() {
        var output = json.createObjectNode();
        for (String field : Draft.FIELDS) output.putObject(field).putNull("value").putNull("evidence");
        output.putObject("name").put("value", "Synthetic campaign").put("evidence", "Synthetic campaign");
        var envelope = json.createObjectNode();
        envelope.putArray("choices").addObject().put("finish_reason", "stop")
                .putObject("message").put("content", output.toString());
        return new Reply(200, envelope.toString());
    }

    private Map<String, String> authorize(MockHttpSession session) throws Exception {
        var response = mvc.perform(write(post(CONNECTION), session, null)).andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store")).andReturn().getResponse();
        var url = URI.create(json.readTree(response.getContentAsString()).path("url").asText());
        assertEquals("https", url.getScheme());
        assertEquals("openrouter.ai", url.getHost());
        assertEquals("/auth", url.getPath());
        assertFalse(url.toString().contains("code_verifier"));
        var parameters = UriComponentsBuilder.fromUri(url).build(true).getQueryParams().toSingleValueMap();
        assertEquals("https://snapflow.example.test" + CALLBACK,
                URLDecoder.decode(parameters.get("callback_url"), StandardCharsets.UTF_8));
        assertEquals("S256", parameters.get("code_challenge_method"));
        return parameters;
    }

    private void finish(MockHttpSession session, String state, String expected) throws Exception {
        var response = mvc.perform(get(CALLBACK).session(session).param("state", state).param("code", "fixture-code"))
                .andExpect(status().isSeeOther()).andExpect(redirectedUrl(expected))
                .andExpect(header().string("Referrer-Policy", "no-referrer"))
                .andExpect(header().string("Cache-Control", "no-store")).andReturn().getResponse();
        assertFalse(response.getContentAsString().contains(KEY));
        assertFalse(response.getHeader("Location").contains("fixture-code"));
    }

    private String createDraftRoute(MockHttpSession session) throws Exception {
        String campaign = mvc.perform(write(post("/api/campaigns"), session,
                        "{\"name\":\"합성 일정\",\"status\":\"SELECTED\"}")).andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        return "/api/campaigns/" + json.readTree(campaign).path("id").asLong() + "/blog-draft";
    }

    private MockHttpSession login(String email) throws Exception {
        var session = new MockHttpSession();
        mvc.perform(write(post("/api/auth/register"), session,
                        json.writeValueAsString(Map.of("email", email, "password", "synthetic-password"))))
                .andExpect(status().isCreated());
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

    private static Reply successfulExchange() {
        return new Reply(200, "{\"key\":\"" + KEY + "\"}");
    }

    record Reply(int status, String body) {}
    record Call(String path, String authorization, JsonNode body) {}

    static class TestClock extends Clock {
        volatile Instant now = Instant.EPOCH;
        void advance(Duration duration) { now = now.plus(duration); }
        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return Clock.fixed(now, zone); }
        @Override public Instant instant() { return now; }
    }

    static class ProviderFixture {
        final HttpServer server;
        final Queue<Reply> responses = new ConcurrentLinkedQueue<>();
        final Queue<Call> calls = new ConcurrentLinkedQueue<>();

        ProviderFixture(ObjectMapper json) throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", exchange -> {
                try (exchange) {
                    calls.add(new Call(exchange.getRequestURI().getPath(), exchange.getRequestHeaders().getFirst("Authorization"),
                            json.readTree(exchange.getRequestBody())));
                    var reply = responses.poll();
                    if (reply == null) reply = new Reply(500, "{}");
                    if (reply.status() == 307) exchange.getResponseHeaders().set("Location", url("/unexpected").toString());
                    byte[] body = reply.body().getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(reply.status(), body.length);
                    exchange.getResponseBody().write(body);
                }
            });
            server.start();
        }

        URI url(String path) {
            return URI.create("http://127.0.0.1:" + server.getAddress().getPort() + path);
        }

        void stop() { server.stop(0); }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class SyntheticProviders {
        @Bean(destroyMethod = "stop")
        ProviderFixture providerFixture(ObjectMapper json) throws IOException { return new ProviderFixture(json); }

        @Bean @Primary
        TestClock openRouterTestClock() { return new TestClock(); }

        @Bean @Primary
        OpenRouterBlogClient loopbackRouter(ProviderFixture provider, ObjectMapper json) {
            return new OpenRouterBlogClient(json, provider.url("/auth/keys"), provider.url("/chat/completions"));
        }

        @Bean
        RestClientCustomizer prohibitExternalCalls() {
            return builder -> builder.requestInterceptor((request, body, execution) -> {
                throw new AssertionError("Unexpected configured provider call");
            });
        }
    }
}
