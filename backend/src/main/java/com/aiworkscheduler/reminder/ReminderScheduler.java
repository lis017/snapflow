package com.aiworkscheduler.reminder;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;

@Configuration
class ReminderClock {

    @Bean
    Clock reminderTime() {
        return Clock.systemUTC();
    }
}

@Configuration
@EnableScheduling
@ConditionalOnProperty(name = "app.reminders.scheduler-enabled", havingValue = "true", matchIfMissing = true)
class ReminderScheduling {
    private final ReminderScheduler scheduler;

    ReminderScheduling(ReminderScheduler scheduler) {
        this.scheduler = scheduler;
    }

    @Scheduled(fixedDelayString = "${app.reminders.poll-delay:PT1M}")
    void poll() {
        scheduler.sendDue();
    }
}

@Component
class ReminderScheduler {

    private final ReminderJobs jobs;
    private final ReminderDelivery delivery;
    private final ResendMail mail;
    private final Clock clock;

    ReminderScheduler(ReminderJobs jobs, ReminderDelivery delivery, ResendMail mail, Clock clock) {
        this.jobs = jobs;
        this.delivery = delivery;
        this.mail = mail;
        this.clock = clock;
    }

    @Scheduled(fixedDelayString = "${app.reminders.poll-delay:PT1M}")
    void sendDue() {
        if (!mail.configured()) return;
        for (long id : jobs.due(clock.instant().getEpochSecond())) {
            delivery.deliver(id);
        }
    }
}
