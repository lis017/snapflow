package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;

import java.math.BigInteger;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

@Component
class ResendMail {

    private final RestClient client;
    private final String apiKey;
    private final String from;
    private final Set<String> recipients;

    ResendMail(RestClient.Builder builder,
               @Value("${app.reminders.api-key:}") String apiKey,
               @Value("${app.reminders.from:}") String from,
               @Value("${app.reminders.recipients:}") String recipients) {
        this.client = builder.baseUrl("https://api.resend.com").build();
        this.apiKey = apiKey;
        this.from = from;
        this.recipients = Arrays.stream(recipients.split(",")).map(String::strip)
                .map(value -> value.toLowerCase(Locale.ROOT)).filter(value -> !value.isBlank())
                .collect(Collectors.toUnmodifiableSet());
    }

    boolean configured() {
        return !apiKey.isBlank() && !from.isBlank() && !recipients.isEmpty();
    }

    boolean allows(String email) {
        return recipients.contains(email);
    }

    Result send(ReminderJobs.Job job) {
        String label = job.kind().label;
        String subject = "체험단 일정 · " + label;
        String message = job.campaignName() + "의 " + label + "은 " + job.eventDate()
                + "입니다.\n체험단 일정에서 자세한 내용을 확인하세요.";
        try {
            JsonNode response = client.post().uri("/emails")
                    .headers(headers -> headers.setBearerAuth(apiKey))
                    .header("Idempotency-Key", job.key())
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("from", from, "to", List.of(job.recipient()), "subject", subject, "text", message))
                    .retrieve().body(JsonNode.class);
            return response != null && response.path("id").isTextual() && !response.path("id").asText().isBlank()
                    ? Result.ACCEPTED : Result.RETRY;
        } catch (RestClientResponseException response) {
            int status = response.getStatusCode().value();
            if (status == 409) {
                return conflict(response);
            }
            if (status == 429) {
                var headers = response.getResponseHeaders();
                return rateLimited(headers == null ? null : headers.getFirst(HttpHeaders.RETRY_AFTER));
            }
            return status == 408 || response.getStatusCode().is5xxServerError()
                    ? Result.RETRY : Result.REJECTED;
        } catch (RestClientException exception) {
            return Result.RETRY;
        }
    }

    private Result conflict(RestClientResponseException response) {
        try {
            JsonNode error = response.getResponseBodyAs(JsonNode.class);
            return error != null && "concurrent_idempotent_requests".equals(error.path("name").asText())
                    ? Result.RETRY : Result.REJECTED;
        } catch (RestClientException exception) {
            return Result.REJECTED;
        }
    }

    private Result rateLimited(String header) {
        if (header == null || !header.strip().matches("[0-9]+")) return Result.RETRY;
        // Delay beyond the delivery window has the same effect as waiting the full window.
        long seconds = new BigInteger(header.strip())
                .min(BigInteger.valueOf(ReminderPolicy.DELIVERY_WINDOW)).longValueExact();
        return new Result(Outcome.RETRY, seconds);
    }

    enum Outcome { ACCEPTED, RETRY, REJECTED }

    record Result(Outcome outcome, long retryAfterSeconds) {
        static final Result ACCEPTED = new Result(Outcome.ACCEPTED, 0);
        static final Result RETRY = new Result(Outcome.RETRY, 0);
        static final Result REJECTED = new Result(Outcome.REJECTED, 0);
    }
}
