package com.aiworkscheduler.reminder;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.time.LocalDate;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

@Repository
class ReminderJobs {

    private final JdbcClient jdbc;

    ReminderJobs(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    void reconcile(long campaignId, String campaignName, String email, ReminderPolicy.Kind kind, LocalDate date, long due) {
        var cancel = date == null
                ? jdbc.sql("""
                    UPDATE email_reminder SET state = 'CANCELLED'
                    WHERE campaign_id = :id AND kind = :kind AND state = 'PENDING'
                    """)
                : jdbc.sql("""
                    UPDATE email_reminder SET state = 'CANCELLED'
                    WHERE campaign_id = :id AND kind = :kind AND state = 'PENDING' AND event_date <> :date
                    """).param("date", date);
        cancel.param("id", campaignId).param("kind", kind.name()).update();
        if (date == null) return;

        var existing = jdbc.sql("""
                SELECT id, state FROM email_reminder
                WHERE campaign_id = :id AND kind = :kind AND event_date = :date
                FOR UPDATE
                """)
                .param("id", campaignId).param("kind", kind.name()).param("date", date)
                .query((row, index) -> new Existing(row.getLong("id"), row.getString("state")))
                .optional();
        if (existing.isEmpty()) {
            jdbc.sql("""
                    INSERT INTO email_reminder (campaign_id, recipient, kind, event_date, scheduled_at,
                        next_attempt_at, delivery_key, campaign_name, state)
                    VALUES (:id, :email, :kind, :date, :due, :due, :key, :name, 'PENDING')
                    """)
                    .param("id", campaignId).param("email", email).param("kind", kind.name())
                    .param("date", date).param("due", due).param("key", UUID.randomUUID().toString())
                    .param("name", campaignName).update();
        } else if (existing.get().state().equals("CANCELLED")) {
            // Returning to the same date reuses the original send key and retry history.
            jdbc.sql("UPDATE email_reminder SET state = 'PENDING' WHERE id = :id")
                    .param("id", existing.get().id()).update();
        }
    }

    void cancelAccount(long owner) {
        jdbc.sql("""
                UPDATE email_reminder SET state = 'CANCELLED' WHERE state = 'PENDING'
                    AND campaign_id IN (SELECT id FROM campaign WHERE owner_id = :owner)
                """).param("owner", owner).update();
    }

    List<Long> due(long now) {
        return jdbc.sql("""
                SELECT id FROM email_reminder WHERE state = 'PENDING' AND next_attempt_at <= :now
                ORDER BY next_attempt_at, id LIMIT 20
                """).param("now", now).query(Long.class).list();
    }

    Optional<Job> lock(long id) {
        return jdbc.sql("""
                SELECT id, recipient, kind, event_date, scheduled_at, next_attempt_at,
                    delivery_key, campaign_name, state, attempts
                FROM email_reminder WHERE id = :id FOR UPDATE
                """).param("id", id).query((row, index) -> new Job(
                row.getLong("id"), row.getString("recipient"), ReminderPolicy.Kind.valueOf(row.getString("kind")),
                row.getObject("event_date", LocalDate.class), row.getLong("scheduled_at"),
                row.getLong("next_attempt_at"), row.getString("delivery_key"), row.getString("campaign_name"),
                row.getString("state"), row.getInt("attempts"))).optional();
    }

    void claim(long id, String token, long until) {
        // Keep PENDING visible to cancellation and use the existing due gate for other workers.
        jdbc.sql("""
                UPDATE email_reminder SET delivery_claim_token = :token, delivery_claim_until = :until, next_attempt_at = :until
                WHERE id = :id
                """).param("id", id).param("token", token).param("until", until).update();
    }

    boolean finishClaim(Job job, String token, long until, String state, int attempts, long nextAttempt,
                        ReminderOutbox.Reason outcome) {
        return jdbc.sql("""
                UPDATE email_reminder
                SET state = CASE WHEN state = 'CANCELLED' AND :state = 'PENDING' THEN 'CANCELLED' ELSE :state END,
                    attempts = :attempts, next_attempt_at = :next, last_outcome = :outcome,
                    delivery_claim_token = NULL, delivery_claim_until = NULL
                WHERE id = :id AND delivery_claim_token = :token
                    AND attempts = :previousAttempts AND next_attempt_at = :until
                    AND state IN ('PENDING', 'CANCELLED')
                """).param("id", job.id()).param("token", token)
                .param("previousAttempts", job.attempts()).param("until", until)
                .param("state", state).param("attempts", attempts).param("next", nextAttempt)
                .param("outcome", outcome.name()).update() == 1;
    }

    void finish(Job job, String state, int attempts, long nextAttempt, ReminderOutbox.Reason outcome) {
        jdbc.sql("""
                UPDATE email_reminder SET state = :state, attempts = :attempts, next_attempt_at = :next,
                    last_outcome = :outcome, delivery_claim_token = NULL, delivery_claim_until = NULL
                WHERE id = :id
                """).param("id", job.id()).param("state", state).param("attempts", attempts)
                .param("next", nextAttempt).param("outcome", outcome.name()).update();
    }

    private record Existing(long id, String state) {}

    record Job(long id, String recipient, ReminderPolicy.Kind kind, LocalDate eventDate,
               long scheduledAt, long nextAttemptAt, String key, String campaignName, String state, int attempts) {}
}
