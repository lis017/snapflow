package com.aiworkscheduler.ops;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

import java.util.Map;
import java.util.UUID;

record ReminderDocument(UUID eventId, String kind, String reason, int attempt, long occurredAt, String note) {
    static final java.util.Set<String> KINDS = java.util.Set.of("VISIT", "REVIEW", "REAPPLY");
    private static final Map<String, String> NOTES = Map.of(
            "ACCEPTED", "provider accepted delivery",
            "PROVIDER_RETRY", "provider backoff retry response",
            "PROVIDER_REJECTED", "provider permanent rejected",
            "RETRY_EXHAUSTED", "attempt budget exhausted",
            "EXPIRED", "delivery window expired",
            "RECIPIENT_BLOCKED", "recipient policy blocked");

    @JsonIgnoreProperties(ignoreUnknown = true)
    record Outcome(UUID id, String kind, String reason, Integer attempt, Long occurredAt) {
        ReminderDocument document() {
            if (id == null || kind == null || reason == null || attempt == null || occurredAt == null ||
                    !KINDS.contains(kind) || !NOTES.containsKey(reason) || attempt < 0 || attempt > 4 || occurredAt <= 0) {
                throw new IllegalArgumentException("Invalid reminder outcome");
            }
            return new ReminderDocument(id, kind, reason, attempt, occurredAt, NOTES.get(reason));
        }
    }
}
