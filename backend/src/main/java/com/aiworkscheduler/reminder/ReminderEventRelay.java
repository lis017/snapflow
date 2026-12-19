package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.scheduling.annotation.Scheduled;

import java.util.UUID;

class ReminderEventRelay {
    private final ReminderOutbox outbox;
    private final ReminderEventWire wire;
    private final ObjectMapper json;
    private final Counter failures;

    ReminderEventRelay(ReminderOutbox outbox, ReminderEventWire wire, ObjectMapper json, MeterRegistry registry) {
        this.outbox = outbox;
        this.wire = wire;
        this.json = json;
        this.failures = registry.counter("snapflow.reminder.relay.failures");
    }

    @Scheduled(fixedDelayString = "${app.reminder-events.poll-delay:PT5S}", initialDelayString = "${app.reminder-events.initial-delay:PT0S}", scheduler = "reminderEventScheduler")
    void relay() {
        for (var event : outbox.pending()) {
            ReminderTraceLog.checkpoint(event.id(), ReminderTraceLog.Point.QUEUED);
            try {
                var message = new OutcomeMessage(event.id(), event.kind(), event.reason(), event.attempt(), event.occurredAt());
                wire.publish(event.kind().name(), json.writeValueAsString(message));
                outbox.published(event.id());
                ReminderTraceLog.checkpoint(event.id(), ReminderTraceLog.Point.PUBLISHED);
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
                return;
            } catch (Exception failed) {
                ReminderTraceLog.checkpoint(event.id(), ReminderTraceLog.Point.PUBLISH_RETRY);
                failures.increment();
                return;
            }
        }
    }

    static ReminderOutbox.Event decode(ObjectMapper json, String payload) throws JsonProcessingException {
        return json.readValue(payload, ReminderOutbox.Event.class);
    }

    // Keep the external message stable if the internal outbox event grows new fields.
    private record OutcomeMessage(UUID id, ReminderPolicy.Kind kind, ReminderOutbox.Reason reason, int attempt, long occurredAt) {}
}

interface ReminderEventWire {
    void publish(String key, String body) throws Exception;
}
