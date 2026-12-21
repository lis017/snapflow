package com.aiworkscheduler.account;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:pilot_account;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "PILOT_CLAIM_ACCOUNT_ID=41", "PILOT_CLAIM_EXPIRES_AT=2099-01-01T00:00:00Z",
        "account.registration.enabled=false", "server.servlet.session.cookie.secure=true"
})
@AutoConfigureMockMvc
class PilotAccountTests {
    private static final String CODE = "A".repeat(43);
    private static final String OLD_EMAIL = "pilot@example.test";
    private static final String OWN_EMAIL = "self@example.test";
    private static final String OLD_PASSWORD = "pilot-fixture-password";
    private static final String NEW_PASSWORD = "personal-fixture-password";
    private static final String DEVICE_COOKIE = "snapflow-remember";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcClient jdbc;
    @Autowired PasswordEncoder passwords;

    @DynamicPropertySource
    static void invitation(DynamicPropertyRegistry properties) {
        properties.add("PILOT_CLAIM_SHA256", () -> TokenDigest.hex(CODE));
    }

    @Test
    void privateOnboardingTransfersTheSameAccountAndOnlyOptedInDevicesSurviveBrowserRestart() throws Exception {
        seed(41, OLD_EMAIL);
        seed(42, "taken@example.test");
        jdbc.sql("INSERT INTO campaign (id,owner_id,name,status,visit_date) VALUES (91,41,'fixture','SELECTED','2026-12-31')")
                .update();
        MvcResult oldLogin = login(OLD_EMAIL, OLD_PASSWORD, true, 204);
        Cookie oldRemembered = oldLogin.getResponse().getCookie(DEVICE_COOKIE);
        MockHttpSession oldSession = (MockHttpSession) oldLogin.getRequest().getSession(false);
        assertNotNull(oldRemembered);
        assertNotNull(oldSession);

        mvc.perform(get("/api/auth/options")).andExpect(jsonPath("$.registrationEnabled").value(false));
        mvc.perform(write(post("/api/auth/register"), new MockHttpSession())
                .contentType(MediaType.APPLICATION_JSON).content(body("", OWN_EMAIL))).andExpect(status().isUnauthorized());
        mvc.perform(post("/api/auth/claim").contentType(MediaType.APPLICATION_JSON).content(body(CODE, OWN_EMAIL)))
                .andExpect(status().isForbidden());
        claim("B".repeat(43), OWN_EMAIL, 404);
        claim(CODE, "taken@example.test", 409);
        claim(CODE, OWN_EMAIL, 204);
        claim(CODE, "other@example.test", 404);

        assertEquals(41L, jdbc.sql("SELECT id FROM app_user WHERE email = :email").param("email", OWN_EMAIL).query(Long.class).single());
        mvc.perform(get("/api/auth/me").session(oldSession)).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/auth/me").cookie(oldRemembered)).andExpect(status().isUnauthorized());
        login(OLD_EMAIL, OLD_PASSWORD, false, 401);

        MvcResult normal = login(OWN_EMAIL, NEW_PASSWORD, false, 204);
        assertNull(normal.getResponse().getCookie(DEVICE_COOKIE));
        mvc.perform(get("/api/auth/me")).andExpect(status().isUnauthorized());

        MvcResult kept = login(OWN_EMAIL, NEW_PASSWORD, true, 204);
        Cookie device = kept.getResponse().getCookie(DEVICE_COOKIE);
        assertNotNull(device);
        assertTrue(device.isHttpOnly());
        assertTrue(device.getSecure());
        assertEquals("Lax", device.getAttribute("SameSite"));
        assertEquals(2_592_000, device.getMaxAge());
        assertNotEquals(device.getValue(), jdbc.sql("SELECT token_digest FROM account_remembered_device").query(String.class).single());

        mvc.perform(get("/api/auth/me").cookie(device)).andExpect(jsonPath("$.email").value(OWN_EMAIL));
        mvc.perform(get("/api/campaigns/schedule").param("month", "2026-12").cookie(device))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].campaignId").value(91));
        mvc.perform(write(post("/api/auth/logout"), new MockHttpSession(), device))
                .andExpect(status().isNoContent()).andExpect(cookie().maxAge(DEVICE_COOKIE, 0));
        mvc.perform(get("/api/auth/me").cookie(device)).andExpect(status().isUnauthorized());
    }

    @Test
    void passwordChangeAndPersistentTokenExpiryRevokeReentry() throws Exception {
        seed(43, "rotate@example.test");
        MvcResult expiringLogin = login("rotate@example.test", OLD_PASSWORD, true, 204);
        Cookie expiring = expiringLogin.getResponse().getCookie(DEVICE_COOKIE);
        jdbc.sql("UPDATE account_remembered_device SET expires_epoch = 0 WHERE account_id = 43").update();
        mvc.perform(get("/api/auth/me").cookie(expiring)).andExpect(status().isUnauthorized());
        MvcResult current = login("rotate@example.test", OLD_PASSWORD, true, 204);
        Cookie remembered = current.getResponse().getCookie(DEVICE_COOKIE);
        MockHttpSession session = (MockHttpSession) current.getRequest().getSession(false);
        mvc.perform(write(post("/api/auth/password"), session, remembered).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsString(Map.of("currentPassword", OLD_PASSWORD, "newPassword", NEW_PASSWORD))))
                .andExpect(status().isNoContent());
        mvc.perform(get("/api/auth/me").cookie(remembered)).andExpect(status().isUnauthorized());
    }

    private void seed(long id, String email) {
        jdbc.sql("INSERT INTO app_user (id,email,password_hash) VALUES (:id,:email,:hash)")
                .param("id", id).param("email", email).param("hash", passwords.encode(OLD_PASSWORD)).update();
    }

    private void claim(String code, String email, int status) throws Exception {
        mvc.perform(write(post("/api/auth/claim"), new MockHttpSession()).contentType(MediaType.APPLICATION_JSON)
                .content(body(code, email))).andExpect(status().is(status));
    }

    private String body(String code, String email) throws Exception {
        return json.writeValueAsString(Map.of("code", code, "email", email, "password", NEW_PASSWORD));
    }

    private MvcResult login(String email, String password, boolean keep, int status) throws Exception {
        var request = write(post("/api/auth/login"), new MockHttpSession()).param("email", email).param("password", password);
        if (keep) request.param("remember-device", "true");
        return mvc.perform(request).andExpect(status().is(status)).andReturn();
    }

    private MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session, Cookie... cookies)
            throws Exception {
        var csrfRequest = get("/api/auth/csrf").session(session);
        if (cookies.length > 0) {
            csrfRequest.cookie(cookies);
            request.cookie(cookies);
        }
        var response = mvc.perform(csrfRequest).andExpect(status().isOk()).andReturn().getResponse();
        var token = json.readTree(response.getContentAsString());
        return request.session(session).header(token.get("headerName").asText(), token.get("token").asText());
    }
}
