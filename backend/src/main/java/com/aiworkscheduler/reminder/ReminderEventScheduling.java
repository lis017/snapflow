package com.aiworkscheduler.reminder;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@Configuration(proxyBeanMethods = false)
@EnableScheduling
@ConditionalOnExpression("'${app.reminder-events.mode:off}' != 'off'")
class ReminderEventScheduling {
    @Bean
    ReminderEventRelay reminderEventRelay(ReminderOutbox outbox, ReminderEventWire wire,
                                         com.fasterxml.jackson.databind.ObjectMapper json,
                                         io.micrometer.core.instrument.MeterRegistry registry) {
        return new ReminderEventRelay(outbox, wire, json, registry);
    }

    @Bean(defaultCandidate = false)
    @Qualifier("reminderEventScheduler")
    ThreadPoolTaskScheduler reminderEventScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setThreadNamePrefix("reminder-event-");
        return scheduler;
    }
}
