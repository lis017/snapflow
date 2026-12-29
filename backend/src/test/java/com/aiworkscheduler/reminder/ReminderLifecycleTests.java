package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.ArgumentCaptor;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.client.RestClient;

import java.time.Instant;
import java.time.LocalDate;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.header;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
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


    @ParameterizedTest(name = "review edit at {0}, first poll at {1}: {2} send(s)")
    @CsvSource({
            "11:59:59, 11:59:59, 1",
            "11:59:59, 12:00:00, 0",
            "12:00:00, 12:00:00, 0"
    })
    void reviewDeadlineChangeRespectsSeoulDeliveryCutoff(String editTime, String pollTime, int sends) throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, campaign("reviewDueDate", "2026-12-15", "VISITED"));
        at("2026-12-15T" + editTime + "Z");
        change(owner, id, campaign("reviewDueDate", "2026-12-16", "VISITED"));
        mvc.perform(get("/api/campaigns/{id}", id).session(owner.session()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reviewDueDate").value("2026-12-16"));

        when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
        at("2026-12-15T" + pollTime + "Z");
        scheduler.sendDue();
        change(owner, id, campaign("reviewDueDate", "2026-12-16", "VISITED"));
        scheduler.sendDue();
        var sent = ArgumentCaptor.forClass(ReminderJobs.Job.class);
        verify(mail, times(sends)).send(sent.capture());
        for (var job : sent.getAllValues()) {
            assertEquals(ReminderPolicy.Kind.REVIEW, job.kind());
            assertEquals(LocalDate.parse("2026-12-16"), job.eventDate());
        }
    }

    @Test
    void restoringAReviewDeadlineDoesNotResendAnAcceptedReminder() throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, campaign("reviewDueDate", "2026-12-16", "VISITED"));
        at("2026-12-15T00:00:00Z");
        long acceptedId = jobs.due(Instant.parse("2026-12-15T00:00:00Z").getEpochSecond()).getFirst();
        when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
        scheduler.sendDue();

        change(owner, id, campaign("reviewDueDate", "2026-12-17", "VISITED"));
        change(owner, id, campaign("reviewDueDate", "2026-12-16", "VISITED"));
        assertEquals("SENT", jobs.lock(acceptedId).orElseThrow().state());
        scheduler.sendDue();
        at("2026-12-16T00:00:00Z");
        scheduler.sendDue();
        verify(mail, times(1)).send(any());
    }

    @ParameterizedTest(name = "Retry-After {0} -> retry second {1}")
    @CsvSource({"120,120,0", "120,121,900", "1,60,0", "malformed,60,0", "999999999999999999999,-1,0"})
    void providerRateLimitRespectsRetryAfterAndKeepsDeliveryKey(String retryAfter, long retryAt, long responseMillis) throws Exception {
        var owner = account();
        preference(owner, true);
        create(owner, campaign("visitDate", "2026-12-28", "SELECTED"));
        var due = Instant.parse("2026-12-27T00:00:00Z");
        at(due.toString());
        long id = jobs.due(due.getEpochSecond()).getFirst();
        String key = jobs.lock(id).orElseThrow().key();

        var builder = RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var adapter = new ResendMail(builder, "synthetic-key", "alerts@example.test", owner.email());
        when(mail.send(any())).thenAnswer(call -> adapter.send(call.getArgument(0)));

        provider.expect(requestTo("https://api.resend.com/emails"))
                .andExpect(header("Idempotency-Key", key))
                .andRespond(withStatus(HttpStatus.TOO_MANY_REQUESTS)
                        .header("Retry-After", retryAfter));
        if (retryAt >= 0) {
            provider.expect(requestTo("https://api.resend.com/emails"))
                    .andExpect(header("Idempotency-Key", key))
                    .andRespond(withSuccess("{\"id\":\"fixture-message\"}", MediaType.APPLICATION_JSON));
        }

        at(due.plusMillis(responseMillis).toString());
        scheduler.sendDue();
        if (retryAt < 0) {
            assertEquals("FAILED", jobs.lock(id).orElseThrow().state());
        } else {
            long probe = responseMillis == 0 && retryAt > 60 ? 60 : retryAt - 1;
            at(due.plusSeconds(probe).toString());
            scheduler.sendDue();
            verify(mail, times(1).description("no request before retry eligibility")).send(any());
            at(due.plusSeconds(retryAt).toString());
            scheduler.sendDue();
            assertEquals("SENT", jobs.lock(id).orElseThrow().state());
        }
        scheduler.sendDue();
        verify(mail, times(retryAt < 0 ? 1 : 2)).send(any());
        provider.verify();
    }

    @RepeatedTest(3)
    void campaignCompletionDoesNotWaitForInProgressProvider() throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, campaign("visitDate", "2026-12-22", "SELECTED"));
        at("2026-12-21T00:00:00Z");

        var enteredProvider = new CountDownLatch(1);
        var releaseProvider = new CountDownLatch(1);
        when(mail.send(any())).thenAnswer(invocation -> {
            enteredProvider.countDown();
            assertTrue(releaseProvider.await(10, TimeUnit.SECONDS), "test did not release provider");
            return ResendMail.Result.RETRY;
        });

        try (var workers = Executors.newFixedThreadPool(2)) {
            var delivery = workers.submit(scheduler::sendDue);
            try {
                assertTrue(enteredProvider.await(5, TimeUnit.SECONDS), "did not reach provider");
                long start = System.nanoTime();
                var completion = workers.submit(() -> {
                    change(owner, id, campaign("visitDate", "2026-12-22", "VISITED"));
                    return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
                });
                try {
                    long elapsed = completion.get(2, TimeUnit.SECONDS);
                    System.out.printf("REMINDER_EDIT before_provider_release=true elapsed_ms=%d%n", elapsed);
                    assertFalse(Boolean.getBoolean("reminder.expectBlocked"));
                } catch (TimeoutException blocked) {
                    releaseProvider.countDown();
                    long elapsed = completion.get(5, TimeUnit.SECONDS);
                    System.out.printf("REMINDER_EDIT before_provider_release=false elapsed_ms=%d%n", elapsed);
                    assertTrue(Boolean.getBoolean("reminder.expectBlocked"), "campaign edit waited for the provider");
                }
            } finally {
                releaseProvider.countDown();
            }
            delivery.get(5, TimeUnit.SECONDS);
        }

        at("2026-12-21T00:01:00Z");
        scheduler.sendDue();
        verify(mail, times(1)).send(any());
    }

    @Test
    void expiredClaimReusesTheProviderKeyAndIgnoresLateCompletion() throws Exception {
        var user = account();
        preference(user, true);
        long campaignId = create(user, campaign("visitDate", "2026-12-24", "SELECTED"));
        String due = "2026-12-23T00:00:00Z";
        at(due);
        long id = jobs.due(Instant.parse(due).getEpochSecond()).getFirst();

        var entered = new CountDownLatch(1);
        var resumed = new CountDownLatch(1);
        when(mail.send(any())).thenAnswer(invocation -> {
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
            entered.countDown();
            assertTrue(resumed.await(5, TimeUnit.SECONDS));
            return ResendMail.Result.REJECTED;
        }).thenReturn(ResendMail.Result.ACCEPTED);

        try (var worker = Executors.newSingleThreadExecutor()) {
            var stale = worker.submit(() -> delivery.deliver(id));
            try {
                assertTrue(entered.await(5, TimeUnit.SECONDS));
                String diagnosis = "/api/campaigns/" + campaignId + "/reminder-diagnosis/VISIT";
                mvc.perform(get(diagnosis).session(user.session())).andExpect(status().isOk())
                        .andExpect(jsonPath("$.finding").value("DELIVERY_CLAIMED"))
                        .andExpect(jsonPath("$.evidence.nextAttemptAt").doesNotExist());

                at("2026-12-23T00:01:29Z");
                delivery.deliver(id);
                verify(mail, times(1)).send(any());

                at("2026-12-23T00:01:30Z");
                mvc.perform(get(diagnosis).session(user.session())).andExpect(status().isOk())
                        .andExpect(jsonPath("$.finding").value("DELIVERY_UNCONFIRMED"))
                        .andExpect(jsonPath("$.verdict").value("UNCONFIRMED"))
                        .andExpect(jsonPath("$.evidence.nextAttemptAt").doesNotExist());
                delivery.deliver(id);
            } finally {
                resumed.countDown();
            }
            stale.get(5, TimeUnit.SECONDS);
        }

        var sent = ArgumentCaptor.forClass(ReminderJobs.Job.class);
        verify(mail, times(2)).send(sent.capture());
        assertEquals(sent.getAllValues().getFirst().key(), sent.getAllValues().getLast().key());
        var saved = jobs.lock(id).orElseThrow();
        assertEquals("SENT", saved.state());
        assertEquals(1, saved.attempts());
    }

    @Test
    void optingOutDuringAnAcceptedSendDoesNotRepeatItAfterOptingIn() throws Exception {
        var owner = account();
        preference(owner, true);
        create(owner, campaign("visitDate", "2026-12-25", "SELECTED"));
        at("2026-12-24T00:00:00Z");

        var sending = new CountDownLatch(1);
        var releaseProvider = new CountDownLatch(1);
        when(mail.send(any())).thenAnswer(invocation -> {
            sending.countDown();
            assertTrue(releaseProvider.await(5, TimeUnit.SECONDS));
            return ResendMail.Result.ACCEPTED;
        });

        try (var workers = Executors.newFixedThreadPool(2)) {
            var delivery = workers.submit(scheduler::sendDue);
            try {
                assertTrue(sending.await(5, TimeUnit.SECONDS));
                var optOut = workers.submit(() -> {
                    preference(owner, false);
                    return null;
                });
                optOut.get(2, TimeUnit.SECONDS);
            } finally {
                releaseProvider.countDown();
            }
            delivery.get(5, TimeUnit.SECONDS);
        }

        preference(owner, true);
        at("2026-12-24T00:02:00Z");
        scheduler.sendDue();
        verify(mail, times(1)).send(any());
    }

    private Map<String, String> campaign(String field, String date, String status) {
        return Map.of("name", "합성 체험단", "status", status, field, date);
    }
}
