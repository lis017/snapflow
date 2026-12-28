package com.aiworkscheduler.reminder;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.Locale;
import java.util.UUID;

import static com.aiworkscheduler.reminder.ReminderOutbox.Reason.*;

@Service
class ReminderDelivery {

    private static final long[] RETRY_DELAYS = {60, 300, 1800};
    // Longer than the configured provider connection and read timeouts.
    private static final long CLAIM_SECONDS = 90;

    private final ReminderJobs jobs;
    private final ResendMail mail;
    private final Clock clock;
    private final ReminderOutbox outbox;
    private final MeterRegistry meters;
    private final TransactionTemplate transaction;

    ReminderDelivery(ReminderJobs jobs, ResendMail mail, Clock clock, ReminderOutbox outbox, MeterRegistry meters,
                     PlatformTransactionManager transactions) {
        this.jobs = jobs;
        this.mail = mail;
        this.clock = clock;
        this.outbox = outbox;
        this.meters = meters;
        this.transaction = new TransactionTemplate(transactions);
    }

    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public void deliver(long id) {
        var claim = transaction.execute(status -> claim(id));
        if (claim == null || clock.instant().getEpochSecond() >= Math.min(claim.until(), claim.expires())) return;

        var result = callProvider(claim.job());
        transaction.executeWithoutResult(status -> complete(claim, result));
    }

    private Claim claim(long id) {
        var candidate = jobs.lock(id);
        if (candidate.isEmpty()) return null;

        var job = candidate.get();
        long now = clock.instant().getEpochSecond();
        if (!job.state().equals("PENDING") || job.nextAttemptAt() > now || !mail.configured()) return null;

        long expires = job.scheduledAt() + ReminderPolicy.DELIVERY_WINDOW;
        var refusal = now >= expires ? EXPIRED : !mail.allows(job.recipient()) ? RECIPIENT_BLOCKED : null;
        if (refusal != null) {
            jobs.finish(job, "FAILED", job.attempts(), now, refusal);
            outbox.record(job.kind(), refusal, job.attempts(), now);
            return null;
        }

        var claim = new Claim(job, UUID.randomUUID().toString(), now + CLAIM_SECONDS, expires);
        jobs.claim(job.id(), claim.token(), claim.until());
        return claim;
    }

    private void complete(Claim claim, ResendMail.Result result) {
        var job = claim.job();
        var completedAt = clock.instant();
        long now = completedAt.getEpochSecond();
        int attempts = job.attempts() + 1;
        if (result.outcome() == ResendMail.Outcome.ACCEPTED) {
            finish(claim, "SENT", attempts, now, now, ACCEPTED);
        } else if (result.outcome() == ResendMail.Outcome.RETRY && attempts <= RETRY_DELAYS.length) {
            long next = now + RETRY_DELAYS[attempts - 1];
            if (result.retryAfterSeconds() > 0) {
                // Persist whole seconds without retrying before the provider's minimum delay.
                long providerNext = now + result.retryAfterSeconds() + (completedAt.getNano() == 0 ? 0 : 1);
                next = Math.max(next, providerNext);
            }
            finish(claim, next < claim.expires() ? "PENDING" : "FAILED", attempts, next, now,
                    next < claim.expires() ? PROVIDER_RETRY : RETRY_EXHAUSTED);
        } else {
            finish(claim, "FAILED", attempts, now, now,
                    result.outcome() == ResendMail.Outcome.RETRY ? RETRY_EXHAUSTED : PROVIDER_REJECTED);
        }
    }

    private ResendMail.Result callProvider(ReminderJobs.Job job) {
        var sample = Timer.start(meters);
        String outcome = "error";
        try {
            var result = mail.send(job);
            outcome = result.outcome().name().toLowerCase(Locale.ROOT);
            return result;
        } finally {
            sample.stop(meters.timer("snapflow.reminder.provider", "outcome", outcome));
        }
    }

    private void finish(Claim claim, String state, int attempts, long next, long now, ReminderOutbox.Reason reason) {
        var job = claim.job();
        if (jobs.finishClaim(job, claim.token(), claim.until(), state, attempts, next, reason)) {
            outbox.record(job.kind(), reason, attempts, now);
        }
    }

    private record Claim(ReminderJobs.Job job, String token, long until, long expires) {}
}
