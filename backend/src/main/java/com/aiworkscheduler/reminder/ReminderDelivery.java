package com.aiworkscheduler.reminder;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;

import static com.aiworkscheduler.reminder.ReminderOutbox.Reason.*;

@Service
class ReminderDelivery {

    private static final long[] RETRY_DELAYS = {60, 300, 1800};

    private final ReminderJobs jobs;
    private final ResendMail mail;
    private final Clock clock;
    private final ReminderOutbox outbox;

    ReminderDelivery(ReminderJobs jobs, ResendMail mail, Clock clock, ReminderOutbox outbox) {
        this.jobs = jobs;
        this.mail = mail;
        this.clock = clock;
        this.outbox = outbox;
    }

    @Transactional
    public void deliver(long id) {
        var candidate = jobs.lock(id);
        if (candidate.isEmpty()) return;

        var job = candidate.get();
        long now = clock.instant().getEpochSecond();
        if (!job.state().equals("PENDING") || job.nextAttemptAt() > now || !mail.configured()) return;

        long expires = job.scheduledAt() + ReminderPolicy.DELIVERY_WINDOW;
        if (now >= expires || !mail.allows(job.recipient())) {
            jobs.finish(job, "FAILED", job.attempts(), now);
            outbox.record(job.kind(), now >= expires ? EXPIRED : RECIPIENT_BLOCKED, job.attempts(), now);
            return;
        }

        // Keep the row locked through the bounded HTTP call so a competing worker or
        // a cancellation cannot race the actual send. Crash recovery reuses the key.
        var result = mail.send(job);
        int attempts = job.attempts() + 1;
        if (result == ResendMail.Result.ACCEPTED) {
            jobs.finish(job, "SENT", attempts, now);
            outbox.record(job.kind(), ACCEPTED, attempts, now);
        } else if (result == ResendMail.Result.RETRY && attempts <= RETRY_DELAYS.length) {
            long next = clock.instant().getEpochSecond() + RETRY_DELAYS[attempts - 1];
            jobs.finish(job, next < expires ? "PENDING" : "FAILED", attempts, next);
            outbox.record(job.kind(), next < expires ? PROVIDER_RETRY : RETRY_EXHAUSTED, attempts, now);
        } else {
            jobs.finish(job, "FAILED", attempts, now);
            outbox.record(job.kind(), result == ResendMail.Result.RETRY ? RETRY_EXHAUSTED : PROVIDER_REJECTED, attempts, now);
        }
    }
}
