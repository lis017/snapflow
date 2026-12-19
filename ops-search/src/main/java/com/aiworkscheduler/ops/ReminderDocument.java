package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.JsonNode;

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

    static ReminderDocument fromWire(JsonNode node) {
        if (node == null || !node.isObject()) throw invalid();
        var rawId = node.path("id");
        var rawKind = node.path("kind");
        var rawReason = node.path("reason");
        var rawAttempt = node.path("attempt");
        var rawTime = node.path("occurredAt");
        if (!rawId.isTextual() || !rawKind.isTextual() || !rawReason.isTextual()
                || !rawAttempt.isIntegralNumber() || !rawAttempt.canConvertToInt()
                || !rawTime.isIntegralNumber() || !rawTime.canConvertToLong()) throw invalid();

        var id = UUID.fromString(rawId.textValue());
        var kind = rawKind.textValue();
        var reason = rawReason.textValue();
        int attempt = rawAttempt.intValue();
        long occurredAt = rawTime.longValue();
        if (!id.toString().equalsIgnoreCase(rawId.textValue()) || !KINDS.contains(kind) || !NOTES.containsKey(reason)
                || attempt < 0 || attempt > 4 || occurredAt <= 0) throw invalid();
        return new ReminderDocument(id, kind, reason, attempt, occurredAt, NOTES.get(reason));
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid reminder outcome");
    }
}
