package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import java.time.LocalDate;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class ResendMailTests {

    @Test
    void responseLossRetryKeepsProviderKeyAndBody() {
        var builder = RestClient.builder();
        var server = MockRestServiceServer.bindTo(builder).build();
        var client = new ResendMail(builder, "synthetic-key", "alerts@example.test", "owner@example.test");

        server.expect(requestTo("https://api.resend.com/emails"))
                .andExpect(method(HttpMethod.POST))
                .andExpect(header("Authorization", "Bearer synthetic-key"))
                .andExpect(header("Idempotency-Key", "fixture-key"))
                .andExpect(jsonPath("$.to[0]").value("owner@example.test"))
                .andExpect(jsonPath("$.subject").value("체험단 일정 · 방문일"))
                .andExpect(jsonPath("$.text").value("가상 체험단의 방문일은 2026-12-16입니다.\n체험단 일정에서 자세한 내용을 확인하세요."))
                .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        server.expect(requestTo("https://api.resend.com/emails"))
                .andExpect(method(HttpMethod.POST))
                .andExpect(header("Idempotency-Key", "fixture-key"))
                .andExpect(jsonPath("$.to[0]").value("owner@example.test"))
                .andExpect(jsonPath("$.subject").value("체험단 일정 · 방문일"))
                .andExpect(jsonPath("$.text").value("가상 체험단의 방문일은 2026-12-16입니다.\n체험단 일정에서 자세한 내용을 확인하세요."))
                .andRespond(withSuccess("{\"id\":\"mock-message\"}", MediaType.APPLICATION_JSON));

        assertTrue(client.configured());
        assertTrue(client.allows("owner@example.test"));
        assertFalse(client.allows("other@example.test"));
        assertEquals(ResendMail.Result.RETRY, client.send(job()));
        assertEquals(ResendMail.Result.ACCEPTED, client.send(job()));
        server.verify();
    }

    @Test
    void onlyConcurrentIdempotencyConflictCanRetry() {
        var builder = RestClient.builder();
        var server = MockRestServiceServer.bindTo(builder).build();
        var client = new ResendMail(builder, "synthetic-key", "alerts@example.test", "owner@example.test");

        server.expect(requestTo("https://api.resend.com/emails"))
                .andRespond(withStatus(HttpStatus.CONFLICT).contentType(MediaType.APPLICATION_JSON)
                        .body("{\"name\":\"concurrent_idempotent_requests\"}"));
        server.expect(requestTo("https://api.resend.com/emails"))
                .andRespond(withStatus(HttpStatus.CONFLICT).contentType(MediaType.APPLICATION_JSON)
                        .body("{\"name\":\"invalid_idempotent_request\"}"));

        assertEquals(ResendMail.Result.RETRY, client.send(job()));
        assertEquals(ResendMail.Result.REJECTED, client.send(job()));
        server.verify();
    }

    private ReminderJobs.Job job() {
        return new ReminderJobs.Job(1L, "owner@example.test", ReminderPolicy.Kind.VISIT,
                LocalDate.parse("2026-12-16"), 0L, 0L, "fixture-key", "가상 체험단", "PENDING", 0);
    }
}
