package com.aiworkscheduler.account;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.util.UriComponentsBuilder;
import org.springframework.web.util.UriUtils;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:kakao_account;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "PILOT_CLAIM_ACCOUNT_ID=81", "PILOT_CLAIM_EXPIRES_AT=2099-01-01T00:00:00Z",
        "KAKAO_CLIENT_ID=synthetic-kakao-id", "KAKAO_CLIENT_SECRET=synthetic-kakao-fixture-secret",
        "KAKAO_REDIRECT_URI=https://snapflow.example.test/login/oauth2/code/kakao",
        "account.registration.enabled=false", "account.kakao.signup.enabled=true",
        "server.servlet.session.cookie.secure=true"
})
@AutoConfigureMockMvc
class KakaoPilotLoginTests {
    private static final String LINK_CODE = "L".repeat(43);
    private static final String COOKIE = "snapflow-remember";
    private static final String LOGIN = "/oauth2/authorization/kakao";
    private static final String CALLBACK = "/login/oauth2/code/kakao";
    private static final AtomicInteger TOKEN_CALLS = new AtomicInteger();
    private static final HttpServer PROVIDER = provider();

    @Autowired MockMvc mvc;
    @Autowired JdbcClient jdbc;
    @Autowired ObjectMapper json;
    @Autowired PasswordEncoder passwords;
    @Autowired KakaoAccounts kakaoAccounts;

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry config) {
        String address = "http://127.0.0.1:" + PROVIDER.getAddress().getPort();
        config.add("KAKAO_AUTHORIZE_URI", () -> address + "/authorize");
        config.add("KAKAO_TOKEN_URI", () -> address + "/token");
        config.add("KAKAO_USER_INFO_URI", () -> address + "/me");
        config.add("PILOT_CLAIM_SHA256", () -> TokenDigest.hex(LINK_CODE));
    }

    @AfterAll
    static void shutdown() {
        PROVIDER.stop(0);
    }

    @Test
    void providerEmailNeverCreatesOrMatchesAnAccountAndEachConnectionNeedsTheRightState() throws Exception {
        mvc.perform(get("/api/auth/options")).andExpect(jsonPath("$.kakaoEnabled").value(true));
        var invalid = new MockHttpSession();
        mvc.perform(post("/api/auth/kakao/start").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isForbidden());
        start(invalid, false, "X".repeat(43), 404);

        var wrongState = new MockHttpSession();
        start(wrongState, false, null, 204);
        String state = authorize(wrongState);
        int before = TOKEN_CALLS.get();
        redirect(wrongState, "invalid-" + state, "unlinked")
                .andExpect(redirectedUrl("/#kakao-error"));
        assertEquals(before, TOKEN_CALLS.get());

        var declined = new MockHttpSession();
        start(declined, false, null, 204);
        mvc.perform(get(CALLBACK).session(declined).param("state", authorize(declined)).param("error", "access_denied"))
                .andExpect(redirectedUrl("/#kakao-error"));
        assertEquals(before, TOKEN_CALLS.get());


    }

    @Test
    void oneTimeConnectionKeepsTheSameScheduleAndRememberedDeviceCanBeRevoked() throws Exception {
        seed(81, "owner@example.test");
        seed(82, "other@example.test");
        jdbc.sql("INSERT INTO account_kakao_identity (account_id,kakao_user_id) VALUES (82,'222')").update();
        jdbc.sql("INSERT INTO campaign (id,owner_id,name,status,visit_date) VALUES (91,81,'원래 일정','SELECTED','2026-12-31')")
                .update();

        var conflict = new MockHttpSession();
        start(conflict, true, LINK_CODE, 204);
        redirect(conflict, authorize(conflict, true), "occupied").andExpect(redirectedUrl("/#kakao-error"));
        assertEquals(0, jdbc.sql("SELECT COUNT(*) FROM account_claim_redemption").query(Integer.class).single());
        mvc.perform(get("/api/auth/me").session(conflict)).andExpect(status().isUnauthorized());

        var linking = new MockHttpSession();
        start(linking, true, LINK_CODE, 204);
        String state = authorize(linking, true);
        start(linking, false, null, 204);
        MvcResult connected = redirect(linking, state, "owner").andExpect(redirectedUrl("/")).andReturn();
        Cookie cookie = connected.getResponse().getCookie(COOKIE);
        assertNotNull(cookie);
        assertTrue(cookie.getSecure());
        assertTrue(cookie.isHttpOnly());
        assertEquals("Lax", cookie.getAttribute("SameSite"));
        assertEquals(2_592_000, cookie.getMaxAge());
        var authenticated = (MockHttpSession) connected.getRequest().getSession(false);
        assertNotNull(authenticated);
        mvc.perform(get("/api/auth/me").session(authenticated)).andExpect(jsonPath("$.email").value("owner@example.test"));
        mvc.perform(get("/api/campaigns/schedule").param("month", "2026-12").cookie(cookie))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1))
                .andExpect(jsonPath("$[0].campaignId").value(91));
        assertEquals(81L, jdbc.sql("SELECT account_id FROM account_kakao_identity WHERE kakao_user_id = '333'").query(Long.class).single());

        var replay = new MockHttpSession();
        start(replay, false, LINK_CODE, 204);
        redirect(replay, authorize(replay, true), "unlinked").andExpect(redirectedUrl("/#kakao-error"));
        assertEquals(2, jdbc.sql("SELECT COUNT(*) FROM account_kakao_identity").query(Integer.class).single());

        var returning = new MockHttpSession();
        start(returning, false, null, 204);
        MvcResult loggedIn = redirect(returning, authorize(returning), "owner").andExpect(redirectedUrl("/")).andReturn();
        assertNull(loggedIn.getResponse().getCookie(COOKIE));
        mvc.perform(get("/api/auth/me").session((MockHttpSession) loggedIn.getRequest().getSession(false)))
                .andExpect(jsonPath("$.email").value("owner@example.test"));

        mvc.perform(write(post("/api/auth/logout"), authenticated, cookie))
                .andExpect(status().isNoContent()).andExpect(cookie().maxAge(COOKIE, 0));
        mvc.perform(get("/api/auth/me").cookie(cookie)).andExpect(status().isUnauthorized());
    }

    @Test
    void firstKakaoLoginCreatesOneAccountAndImmediatelyOpensItsSchedule() throws Exception {
        var first = new MockHttpSession();
        start(first, true, null, 204);
        var result = redirect(first, authorize(first), "new").andExpect(redirectedUrl("/")).andReturn();
        var session = (MockHttpSession) result.getRequest().getSession(false);
        assertNotNull(session);
        var remembered = result.getResponse().getCookie(COOKIE);
        assertNotNull(remembered);
        mvc.perform(get("/api/auth/me").session(session))
                .andExpect(jsonPath("$.email").value("카카오 계정")).andExpect(jsonPath("$.kakaoOnly").value(true));
        mvc.perform(get("/api/campaigns/schedule").session(session).param("month", "2026-12"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(0));
        String lookup = "SELECT account_id FROM account_kakao_identity WHERE kakao_user_id = '444'";
        long id = jdbc.sql(lookup).query(Long.class).single();
        mvc.perform(write(put("/api/campaigns/email-reminders"), session).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsString(Map.of("enabled", true)))).andExpect(status().isForbidden());
        mvc.perform(write(multipart("/api/campaigns/extract"), session).param("text", "synthetic"))
                .andExpect(status().isForbidden());
        var photo = new MockMultipartFile("image", "fixture.png", "image/png", new byte[]{1});
        mvc.perform(write(multipart("/api/campaigns/extract").file(photo), session)
                .param("provider", "openrouter").param("openRouterPhotoConsent", "true"))
                .andExpect(status().isServiceUnavailable());
        var fresh = new MockHttpSession();
        start(fresh, false, null, 204);
        redirect(fresh, authorize(fresh), "new").andExpect(redirectedUrl("/"));
        assertEquals(id, jdbc.sql(lookup).query(Long.class).single());
        int count = jdbc.sql("SELECT COUNT(*) FROM app_user").query(Integer.class).single();
        assertThrows(org.springframework.web.server.ResponseStatusException.class, () -> kakaoAccounts.provision("444"));
        assertEquals(count, jdbc.sql("SELECT COUNT(*) FROM app_user").query(Integer.class).single());
        String confirmation = json.writeValueAsString(Map.of("confirmKakao", true));
        mvc.perform(write(delete("/api/auth/me"), new MockHttpSession(), remembered)
                .contentType(MediaType.APPLICATION_JSON).content(confirmation)).andExpect(status().isForbidden());
        mvc.perform(write(delete("/api/auth/me"), session).contentType(MediaType.APPLICATION_JSON)
                .content(confirmation)).andExpect(status().isNoContent());
        assertTrue(jdbc.sql(lookup).query(Long.class).optional().isEmpty());
    }

    private void seed(long id, String email) {
        jdbc.sql("INSERT INTO app_user (id,email,password_hash) VALUES (:id,:email,:hash)")
                .param("id", id).param("email", email).param("hash", passwords.encode("synthetic-fixture-password")).update();
    }

    private void start(MockHttpSession session, boolean remember, String code, int expected) throws Exception {
        Map<String, Object> body = new HashMap<>();
        body.put("remember", remember);
        if (code != null) body.put("linkCode", code);
        mvc.perform(write(post("/api/auth/kakao/start"), session).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsString(body))).andExpect(status().is(expected));
    }

    private String authorize(MockHttpSession session) throws Exception {
        return authorize(session, false);
    }

    private String authorize(MockHttpSession session, boolean link) throws Exception {
        String location = mvc.perform(get(LOGIN).session(session)).andExpect(status().is3xxRedirection())
                .andReturn().getResponse().getRedirectedUrl();
        assertNotNull(location);
        var params = UriComponentsBuilder.fromUriString(location).build().getQueryParams();
        assertEquals("synthetic-kakao-id", params.getFirst("client_id"));
        assertNull(params.getFirst("scope"));
        assertEquals(link ? "login" : null, params.getFirst("prompt"));
        assertNotNull(params.getFirst("state"));
        return UriUtils.decode(params.getFirst("state"), StandardCharsets.UTF_8);
    }

    private org.springframework.test.web.servlet.ResultActions redirect(MockHttpSession session, String state, String code)
            throws Exception {
        return mvc.perform(get(CALLBACK).session(session).param("state", state).param("code", code));
    }

    private MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session, Cookie... cookies)
            throws Exception {
        var csrf = get("/api/auth/csrf").session(session);
        if (cookies.length > 0) {
            csrf.cookie(cookies);
            request.cookie(cookies);
        }
        var response = mvc.perform(csrf).andExpect(status().isOk()).andReturn().getResponse();
        var token = json.readTree(response.getContentAsString());
        return request.session(session).header(token.get("headerName").asText(), token.get("token").asText());
    }

    private static HttpServer provider() {
        try {
            var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/token", exchange -> {
                TOKEN_CALLS.incrementAndGet();
                var form = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                // Exercise the documented client_secret_post exchange without a real Kakao credential.
                if (!form.contains("client_secret=synthetic-kakao-fixture-secret") || !form.contains("grant_type=authorization_code")) {
                    send(exchange, 400, "{\"error\":\"invalid_request\"}");
                    return;
                }
                String access = form.contains("code=owner") ? "333" : form.contains("code=occupied") ? "222" : form.contains("code=new") ? "444" : "111";
                send(exchange, 200, "{\"access_token\":\"" + access + "\",\"token_type\":\"Bearer\",\"expires_in\":600}");
            });
            server.createContext("/me", exchange -> {
                String header = exchange.getRequestHeaders().getFirst("Authorization");
                if (header == null || !header.matches("Bearer (111|222|333|444)")) {
                    send(exchange, 401, "{}");
                    return;
                }
                send(exchange, 200, "{\"id\":" + header.substring(7) + ",\"kakao_account\":{\"email\":\"owner@example.test\"}}");
            });
            server.start();
            return server;
        } catch (IOException exception) {
            throw new IllegalStateException(exception);
        }
    }

    private static void send(HttpExchange request, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        request.getResponseHeaders().add("Content-Type", "application/json");
        request.sendResponseHeaders(status, bytes.length);
        try (var response = request.getResponseBody()) {
            response.write(bytes);
        }
    }
}
