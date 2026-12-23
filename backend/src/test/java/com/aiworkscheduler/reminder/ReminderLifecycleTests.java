package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.ArgumentCaptor;

import java.time.LocalDate;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ReminderLifecycleTests extends ReminderIntegrationSupport {

    @Test
    void staleCampaignEditDoesNotRescheduleAnEnabledReminder() throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, campaign("visitDate", "2026-12-14", "SELECTED"));
        change(owner, id, campaign("visitDate", "2026-12-16", "SELECTED"));

        mvc.perform(write(put("/api/campaigns/{id}", id), owner.session()).header("If-Match", "\"0\"")
                .content(body(campaign("visitDate", "2026-12-14", "SELECTED"))))
                .andExpect(status().isPreconditionFailed());

        at("2026-12-13T00:00:00Z");
        scheduler.sendDue();
        verify(mail, never()).send(any());
        at("2026-12-15T00:00:00Z");
        when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
        scheduler.sendDue();
        var delivered = ArgumentCaptor.forClass(ReminderJobs.Job.class);
        verify(mail).send(delivered.capture());
        assertEquals(owner.email(), delivered.getValue().recipient());
        assertEquals(LocalDate.parse("2026-12-16"), delivered.getValue().eventDate());
    }

    @ParameterizedTest(name = "{0}: reschedule, cancel, retry, one email")
    @CsvSource({
            "visitDate, VISIT, VISITED, 방문일",
            "reviewDueDate, REVIEW, REVIEW_COMPLETED, 리뷰 마감일"
    })
    void oneDayBeforeThroughCampaignApi(String field, ReminderPolicy.Kind kind, String completed, String label)
            throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, campaign(field, "2026-12-14", "SELECTED"));
        change(owner, id, campaign(field, "2026-12-15", "SELECTED"));
        at("2026-12-13T00:00:00Z");
        scheduler.sendDue();
        verify(mail, never().description("moved date cancels previous reservation")).send(any());

        change(owner, id, campaign(field, "2026-12-15", completed));
        at("2026-12-14T00:00:00Z");
        scheduler.sendDue();
        verify(mail, never().description("completed event cancels email")).send(any());

        change(owner, id, campaign(field, "2026-12-16", "SELECTED"));
        at("2026-12-14T23:59:59Z");
        scheduler.sendDue();
        verify(mail, never().description("not before 09:00 KST")).send(any());

        when(mail.send(any())).thenReturn(ResendMail.Result.RETRY, ResendMail.Result.ACCEPTED);
        at("2026-12-15T00:00:00Z");
        scheduler.sendDue();
        at("2026-12-15T00:00:59Z");
        scheduler.sendDue();
        verify(mail, times(1).description("one attempt before retry interval")).send(any());

        at("2026-12-15T00:01:00Z");
        scheduler.sendDue();
        scheduler.sendDue();
        var capture = ArgumentCaptor.forClass(ReminderJobs.Job.class);
        verify(mail, times(2).description("repeat polling cannot send after acceptance")).send(capture.capture());
        var first = capture.getAllValues().getFirst();
        var second = capture.getAllValues().getLast();
        assertEquals(first.key(), second.key(), "retry must reuse the delivery key");
        assertEquals(kind, second.kind());
        assertEquals(label, second.kind().label);
        assertEquals(owner.email(), second.recipient());
        assertEquals(LocalDate.parse("2026-12-16"), second.eventDate());
        assertEquals("합성 체험단", second.campaignName());
    }

    private Map<String, String> campaign(String field, String date, String status) {
        return Map.of("name", "합성 체험단", "status", status, field, date);
    }
}
