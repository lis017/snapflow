package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.web.client.RestClientCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.client.ExpectedCount;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.test.web.client.SimpleRequestExpectationManager;

import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.hamcrest.Matchers.startsWith;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.jsonPath;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "app.reminders.scheduler-enabled=false",
        "app.extraction.api-key=fixture-key",
        "spring.datasource.url=jdbc:h2:mem:mvp-visit-acceptance;MODE=MySQL;DB_CLOSE_DELAY=-1"
})
class MvpVisitAcceptanceTests extends ReminderIntegrationSupport {
    private static final String CAMPAIGN = "/api/campaigns/{id}";
    private static final String VISIT_DATE = "2026-12-18";
    private static final Instant DUE = Instant.parse("2026-12-17T00:00:00Z");

    @Autowired SimpleRequestExpectationManager provider;
    @Autowired JdbcClient jdbc;

    @Test
    void confirmedVisitSendsOneReminder() throws Exception {
        checkVisitReminder(false);
    }

    @Test
    void completedVisitCancelsReminderBeforeDelivery() throws Exception {
        checkVisitReminder(true);
    }

    private void checkVisitReminder(boolean completedBeforeDelivery) throws Exception {
        var owner = account();
        preference(owner, true);
        var draft = extractSelectionScreenshot(owner);

        mvc.perform(get("/api/campaigns").session(owner.session()))
                .andExpect(status().isOk())
                .andExpect(content().json("[]", true));
        assertEquals(0L, reservationCount(owner), "extraction alone must not schedule email");

        String name = draft.at("/name/value").asText();
        var confirmed = Map.of("name", name, "status", draft.at("/status/value").asText(), "visitDate", VISIT_DATE);
        String saved = mvc.perform(write(post("/api/campaigns"), owner.session())
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-SnapFlow-Draft-Review", "v1.KKFAA")
                        .content(body(confirmed)))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(saved).get("id").asLong();

        mvc.perform(get(CAMPAIGN, id).session(owner.session()))
                .andExpect(status().isOk())
                .andExpect(content().json(body(confirmed), false));
        mvc.perform(get("/api/campaigns/schedule").session(owner.session()).param("month", "2026-12"))
                .andExpect(status().isOk())
                .andExpect(content().json(json.writeValueAsString(List.of(Map.of(
                        "campaignId", id, "campaignName", name, "type", "VISIT",
                        "status", "SELECTED", "date", VISIT_DATE))), true));

        assertEquals(1L, reservationCount(owner));
        long jobId = jdbc.sql("SELECT id FROM email_reminder WHERE campaign_id = :id")
                .param("id", id).query(Long.class).single();
        var reservation = jobs.lock(jobId).orElseThrow();
        assertEquals(ReminderPolicy.Kind.VISIT, reservation.kind());
        assertEquals(LocalDate.parse(VISIT_DATE), reservation.eventDate());
        assertEquals(DUE.getEpochSecond(), reservation.scheduledAt(), "day before at 09:00 Asia/Seoul");
        assertEquals("PENDING", reservation.state());

        when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
        at(DUE.minusSeconds(1).toString());
        scheduler.sendDue();
        verify(mail, never()).send(any());

        if (completedBeforeDelivery) {
            change(owner, id, Map.of("name", name, "status", "VISITED", "visitDate", VISIT_DATE));
            mvc.perform(get(CAMPAIGN, id).session(owner.session()))
                    .andExpect(status().isOk())
                    .andExpect(content().json("{\"status\":\"VISITED\"}", false));
            assertEquals("CANCELLED", jobs.lock(jobId).orElseThrow().state());
        }

        at(DUE.toString());
        scheduler.sendDue();
        scheduler.sendDue();
        if (completedBeforeDelivery) {
            verify(mail, never()).send(any());
        } else {
            var delivery = ArgumentCaptor.forClass(ReminderJobs.Job.class);
            verify(mail).send(delivery.capture());
            assertEquals(jobId, delivery.getValue().id());
            assertEquals(owner.email(), delivery.getValue().recipient());
            assertEquals("SENT", jobs.lock(jobId).orElseThrow().state());
        }
    }

    private JsonNode extractSelectionScreenshot(Account owner) throws Exception {
        provider.reset();
        var capture = new ClassPathResource("extraction/visit-selection.png");
        byte[] screenshot;
        try (var input = capture.getInputStream()) {
            screenshot = input.readAllBytes();
        }
        provider.expectRequest(ExpectedCount.once(), requestTo("https://api.openai.com/v1/responses"))
                .andExpect(jsonPath("$.input[0].content[0].text").value("Message reference date: unknown"))
                .andExpect(jsonPath("$.input[0].content[1].image_url").value(startsWith("data:image/png;base64,")))
                .andRespond(withSuccess(new ClassPathResource("extraction/responses-ambiguous-visit.json"),
                        MediaType.APPLICATION_JSON));
        var image = new MockMultipartFile("image", "visit-selection.png", MediaType.IMAGE_PNG_VALUE, screenshot);
        String response = mvc.perform(write(multipart("/api/campaigns/extract").file(image), owner.session())
                        .contentType(MediaType.MULTIPART_FORM_DATA))
                .andExpect(status().isOk())
                .andExpect(content().json("""
                        {"name":{"value":"가상 체험단"},"status":{"value":"SELECTED"},
                         "visitDate":{"value":null,"evidence":"다음 주 금요일"}}
                        """, false))
                .andReturn().getResponse().getContentAsString();
        provider.verify();
        return json.readTree(response);
    }

    private long reservationCount(Account owner) {
        return jdbc.sql("SELECT COUNT(*) FROM email_reminder WHERE recipient = :email")
                .param("email", owner.email()).query(Long.class).single();
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class SyntheticProvider {
        @Bean
        SimpleRequestExpectationManager provider() {
            return new SimpleRequestExpectationManager();
        }

        @Bean
        RestClientCustomizer stubProviderTransport(SimpleRequestExpectationManager provider) {
            return builder -> MockRestServiceServer.bindTo(builder).build(provider);
        }
    }
}
