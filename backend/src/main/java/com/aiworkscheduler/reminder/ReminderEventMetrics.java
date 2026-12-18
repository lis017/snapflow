package com.aiworkscheduler.reminder;

import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

import java.time.Clock;

@Component
class ReminderEventMetrics {
    ReminderEventMetrics(JdbcClient jdbc, Clock clock, MeterRegistry meters) {
        meters.gauge("snapflow.reminder.outbox.pending", jdbc, source -> source.sql(
                "SELECT COUNT(*) FROM reminder_outbox WHERE published_at IS NULL").query(Long.class).single());
        meters.gauge("snapflow.reminder.outbox.oldest.seconds", jdbc, source -> source.sql(
                "SELECT MIN(occurred_at) FROM reminder_outbox WHERE published_at IS NULL")
                .query(Long.class).optional().map(time -> Math.max(0, clock.instant().getEpochSecond() - time)).orElse(0L));
        for (var reason : ReminderOutbox.Reason.values()) {
            io.micrometer.core.instrument.Gauge.builder("snapflow.reminder.outcomes.last.hour", jdbc, source -> source.sql(
                    "SELECT COUNT(*) FROM reminder_outbox WHERE reason = :reason AND occurred_at >= :since")
                    .param("reason", reason.name()).param("since", clock.instant().getEpochSecond() - 3600)
                    .query(Long.class).single()).tag("reason", reason.name()).register(meters);
        }
    }
}
