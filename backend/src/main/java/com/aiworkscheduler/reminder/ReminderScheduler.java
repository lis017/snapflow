package com.aiworkscheduler.reminder;

import io.micrometer.core.instrument.DistributionSummary;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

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
    private final ExecutorService workers;
    private final Timer sweep;
    private final Timer dueQuery;
    private final DistributionSummary batchSize;

    ReminderScheduler(ReminderJobs jobs, ReminderDelivery delivery, ResendMail mail, Clock clock,
                      MeterRegistry meters, @Value("${app.reminders.delivery-workers:1}") int concurrency) {
        if (concurrency < 1 || concurrency > 4) throw new IllegalArgumentException("Reminder workers must be 1–4");
        this.jobs = jobs;
        this.delivery = delivery;
        this.mail = mail;
        this.clock = clock;
        this.workers = concurrency == 1 ? null : Executors.newFixedThreadPool(concurrency,
                Thread.ofPlatform().name("reminder-delivery-", 0).factory());
        this.sweep = meters.timer("snapflow.reminder.sweep");
        this.dueQuery = meters.timer("snapflow.reminder.due.query");
        this.batchSize = meters.summary("snapflow.reminder.sweep.size");
    }

    synchronized void sendDue() {
        if (!mail.configured()) return;
        sweep.record(() -> {
            List<Long> ids = dueQuery.record(() -> jobs.due(clock.instant().getEpochSecond()));
            batchSize.record(ids.size());
            if (workers == null) ids.forEach(delivery::deliver);
            else dispatch(ids);
        });
    }

    private void dispatch(List<Long> ids) {
        List<Callable<Void>> tasks = ids.stream().<Callable<Void>>map(id -> () -> {
            delivery.deliver(id);
            return null;
        }).toList();
        try {
            // The database query caps the queue to 20 and the next sweep waits for this one.
            for (var task : workers.invokeAll(tasks)) task.get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Reminder sweep interrupted", interrupted);
        } catch (ExecutionException failed) {
            throw new IllegalStateException("Reminder worker failed", failed.getCause());
        }
    }

    @PreDestroy
    void stopWorkers() {
        if (workers != null) workers.shutdown();
    }
}
