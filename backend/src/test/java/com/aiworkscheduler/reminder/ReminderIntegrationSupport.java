package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;

import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = "app.reminders.scheduler-enabled=false")
@AutoConfigureMockMvc
abstract class ReminderIntegrationSupport {
    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired ReminderScheduler scheduler;
    @Autowired ReminderJobs jobs;
    @Autowired ReminderDelivery delivery;
    @MockitoBean Clock clock;
    @MockitoBean ResendMail mail;

    @BeforeEach
    void isolateClockAndDelivery() {
        at("2026-12-10T00:00:00Z");
        when(mail.configured()).thenReturn(true);
        when(mail.allows(anyString())).thenReturn(true);
    }

    void at(String utc) {
        when(clock.instant()).thenReturn(Instant.parse(utc));
    }

    Account account() throws Exception {
        String email = "reminder-" + UUID.randomUUID() + "@example.test";
        String password = "synthetic-reminder-passphrase";
        var session = new MockHttpSession();
        mvc.perform(write(post("/api/auth/register"), session)
                .content(body(Map.of("email", email, "password", password)))).andExpect(status().isCreated());
        var authenticated = mvc.perform(write(post("/api/auth/login"), session)
                .param("email", email).param("password", password))
                .andExpect(status().isNoContent()).andReturn().getRequest().getSession(false);
        return new Account(email, (MockHttpSession) authenticated);
    }

    void preference(Account account, boolean enabled) throws Exception {
        mvc.perform(write(put("/api/campaigns/email-reminders"), account.session())
                .content(body(Map.of("enabled", enabled)))).andExpect(status().isOk());
    }

    long create(Account account, Map<String, ?> data) throws Exception {
        String response = mvc.perform(write(post("/api/campaigns"), account.session()).content(body(data)))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        return json.readTree(response).get("id").asLong();
    }

    void change(Account account, long id, Map<String, ?> data) throws Exception {
        mvc.perform(write(put("/api/campaigns/{id}", id), account.session()).content(body(data)))
                .andExpect(status().isOk());
    }

    String body(Map<String, ?> fields) throws Exception {
        return json.writeValueAsString(fields);
    }

    MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session) throws Exception {
        String response = mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        var csrf = json.readTree(response);
        return request.session(session).contentType(MediaType.APPLICATION_JSON)
                .header(csrf.get("headerName").asText(), csrf.get("token").asText());
    }

    record Account(String email, MockHttpSession session) {}
}
