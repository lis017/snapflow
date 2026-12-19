package com.aiworkscheduler.reminder;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.UUID;

final class ReminderTraceLog {
    private static final Logger LOG = LoggerFactory.getLogger(ReminderTraceLog.class);

    enum Point {
        QUEUED("relay", "queued"), PUBLISHED("relay", "published"), PUBLISH_RETRY("relay", "publish_retry"),
        CONSUMED("worker", "consumed"), RECEIVED("worker", "received"), RECEIVE_RETRY("worker", "receive_retry");

        final String component;
        final String checkpoint;

        Point(String component, String checkpoint) {
            this.component = component;
            this.checkpoint = checkpoint;
        }
    }

    static void checkpoint(UUID eventId, Point point) {
        if (!LOG.isInfoEnabled() || eventId == null) return;
        LOG.info("reminder_trace trace_id={} service_name={} event={}",
                eventId.toString().replace("-", ""), point.component, point.checkpoint);
    }

    private ReminderTraceLog() {}
}
