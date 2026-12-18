package com.aiworkscheduler.reminder;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.time.Clock;
import java.util.List;
import java.util.UUID;

@Repository
class ReminderOutbox {
    enum Reason { ACCEPTED, PROVIDER_RETRY, PROVIDER_REJECTED, RETRY_EXHAUSTED, EXPIRED, RECIPIENT_BLOCKED }
    record Event(UUID id, ReminderPolicy.Kind kind, Reason reason, int attempt, long occurredAt) {}

    private final JdbcClient jdbc;
    private final Clock clock;
    private final boolean enabled;

    ReminderOutbox(JdbcClient jdbc, Clock clock, @Value("${app.reminder-events.mode:off}") String mode) {
        if (!List.of("off", "kafka", "rabbit").contains(mode)) {
            throw new IllegalArgumentException("Reminder event mode must be off, kafka or rabbit");
        }
        this.jdbc = jdbc;
        this.clock = clock;
        this.enabled = !mode.equals("off");
    }

    void record(ReminderPolicy.Kind kind, Reason reason, int attempt, long time) {
        if (!enabled) return;
        jdbc.sql("""
                INSERT INTO reminder_outbox (id, kind, reason, attempt, occurred_at)
                VALUES (:id, :kind, :reason, :attempt, :time)
                """)
                .param("id", UUID.randomUUID().toString()).param("kind", kind.name())
                .param("reason", reason.name()).param("attempt", attempt).param("time", time).update();
    }

    List<Event> pending() {
        return jdbc.sql("""
                SELECT id, kind, reason, attempt, occurred_at FROM reminder_outbox
                WHERE published_at IS NULL ORDER BY occurred_at, id LIMIT 20
                """).query((row, index) -> new Event(UUID.fromString(row.getString("id")),
                ReminderPolicy.Kind.valueOf(row.getString("kind")), Reason.valueOf(row.getString("reason")),
                row.getInt("attempt"), row.getLong("occurred_at"))).list();
    }

    void published(UUID id) {
        jdbc.sql("UPDATE reminder_outbox SET published_at = :time WHERE id = :id AND published_at IS NULL")
                .param("time", clock.instant().getEpochSecond()).param("id", id.toString()).update();
    }

    void receive(Event event) {
        try {
            jdbc.sql("INSERT INTO reminder_event_receipt (event_id) VALUES (:id)")
                    .param("id", event.id().toString()).update();
        } catch (DuplicateKeyException duplicate) {
            // The primary key is the idempotency boundary for this audit projection.
        }
    }
}
