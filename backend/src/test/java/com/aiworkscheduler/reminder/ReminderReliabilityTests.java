package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.time.Instant;
import java.time.LocalDate;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class ReminderReliabilityTests extends ReminderIntegrationSupport {

    @Test
    void reapplySurvivesReviewCompletionAndFollowsOptInAndOut() throws Exception {
        var user = account();
        mvc.perform(get("/api/campaigns/email-reminders").session(user.session()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.enabled").value(false));
        long id = create(user, reapply("2026-12-17"));
        at("2026-12-17T00:00:00Z");
        scheduler.sendDue();
        verify(mail, never()).send(any());

        preference(user, true);
        preference(user, false);
        scheduler.sendDue();
        verify(mail, never()).send(any());

        preference(user, true);
        when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
        scheduler.sendDue();
        var sent = ArgumentCaptor.forClass(ReminderJobs.Job.class);
        verify(mail).send(sent.capture());
        assertEquals(ReminderPolicy.Kind.REAPPLY, sent.getValue().kind());
        assertEquals(LocalDate.parse("2026-12-17"), sent.getValue().eventDate());
        assertEquals(user.email(), sent.getValue().recipient());

        change(user, id, reapply("2026-12-18"));
        change(user, id, reapply("2026-12-17"));
        scheduler.sendDue();
        verify(mail, times(1)).send(any());
    }

    @Test
    void twoWorkersCannotSendTheSameRowTwice() throws Exception {
        var user = account();
        preference(user, true);
        create(user, reapply("2026-12-18"));
        String due = "2026-12-18T00:00:00Z";
        at(due);
        var rows = jobs.due(Instant.parse(due).getEpochSecond());
        assertEquals(1, rows.size());
        long id = rows.getFirst();

        var sending = new CountDownLatch(1);
        var secondStarted = new CountDownLatch(1);
        var complete = new CountDownLatch(1);
        when(mail.send(any())).thenAnswer(invocation -> {
            sending.countDown();
            if (!complete.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("Send stayed blocked");
            return ResendMail.Result.ACCEPTED;
        });

        try (var workers = Executors.newFixedThreadPool(2)) {
            var first = workers.submit(() -> delivery.deliver(id));
            try {
                assertTrue(sending.await(5, TimeUnit.SECONDS));
                var second = workers.submit(() -> {
                    secondStarted.countDown();
                    delivery.deliver(id);
                });
                assertTrue(secondStarted.await(5, TimeUnit.SECONDS));
                assertThrows(TimeoutException.class, () -> second.get(150, TimeUnit.MILLISECONDS));
                complete.countDown();
                first.get(5, TimeUnit.SECONDS);
                second.get(5, TimeUnit.SECONDS);
            } finally {
                complete.countDown();
            }
        }
        verify(mail, times(1)).send(any());
    }

    @Test
    void retriesStopAfterFourAttemptsAndExpiredOrUnapprovedJobsAreNotSent() throws Exception {
        var user = account();
        preference(user, true);
        create(user, reapply("2026-12-19"));
        when(mail.send(any())).thenReturn(ResendMail.Result.RETRY);
        for (String time : new String[]{"00:00:00", "00:01:00", "00:06:00", "00:36:00", "01:36:00"}) {
            at("2026-12-19T" + time + "Z");
            scheduler.sendDue();
        }
        verify(mail, times(4)).send(any());

        create(user, reapply("2026-12-20"));
        at("2026-12-20T12:00:00Z");
        scheduler.sendDue();
        verify(mail, times(4)).send(any());

        create(user, reapply("2026-12-21"));
        when(mail.allows(user.email())).thenReturn(false);
        at("2026-12-21T00:00:00Z");
        scheduler.sendDue();
        verify(mail, times(4)).send(any());
    }

    private Map<String, String> reapply(String date) {
        return Map.of("name", "재지원 합성 체험단", "status", "REVIEW_COMPLETED", "reapplyDate", date);
    }
}
