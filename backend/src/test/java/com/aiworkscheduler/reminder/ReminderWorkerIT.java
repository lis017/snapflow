package com.aiworkscheduler.reminder;

import com.aiworkscheduler.SchedulerApplication;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.testcontainers.containers.MySQLContainer;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ReminderWorkerIT {
    private static final Instant DUE = Instant.parse("2027-01-01T00:00:00Z");

    @Test
    void fixedBatchRetainsRetryAndFailureSemantics() throws Exception {
        int workers = Integer.getInteger("reminder.lab.workers", 1);
        try (var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            mysql.start();
            try (var context = new SpringApplicationBuilder(SchedulerApplication.class, ProviderFixture.class).run(
                    "--spring.config.location=file:src/main/resources/application.properties",
                    "--spring.datasource.url=" + mysql.getJdbcUrl(), "--spring.datasource.username=" + mysql.getUsername(),
                    "--spring.datasource.password=" + mysql.getPassword(), "--server.port=-1",
                    "--app.reminders.scheduler-enabled=false", "--app.reminders.delivery-workers=" + workers)) {
                var jdbc = context.getBean(JdbcClient.class);
                var scheduler = context.getBean(ReminderScheduler.class);
                var provider = context.getBean(Provider.class);
                for (int round = 0; round <= 3; round++) {
                    jdbc.sql("DELETE FROM email_reminder").update();
                    jdbc.sql("DELETE FROM campaign").update();
                    jdbc.sql("DELETE FROM app_user").update();
                    jdbc.sql("INSERT INTO app_user (email, password_hash) VALUES ('worker@example.test', 'synthetic')").update();
                    for (int index = 0; index < 20; index++) {
                        String name = "fixture-" + index;
                        jdbc.sql("INSERT INTO campaign (owner_id, name, status) SELECT id, :name, 'SELECTED' FROM app_user")
                                .param("name", name).update();
                        long campaign = jdbc.sql("SELECT id FROM campaign WHERE name=:name").param("name", name)
                                .query(Long.class).single();
                        context.getBean(ReminderJobs.class).reconcile(campaign, name, "worker@example.test",
                                ReminderPolicy.Kind.REAPPLY, LocalDate.of(2027, 1, 1), DUE.getEpochSecond());
                    }
                    provider.reset();
                    scheduler.sendDue();
                    long duration = millis(System.nanoTime() - provider.started);
                    var results = jdbc.sql("SELECT state, next_attempt_at, attempts FROM email_reminder")
                            .query((row, index) -> new Result(row.getString(1), row.getLong(2), row.getInt(3))).list();
                    assertThat(results).hasSize(20).allSatisfy(result -> assertThat(result.attempts()).isEqualTo(1));
                    assertThat(results.stream().filter(x -> x.state().equals("SENT"))).hasSize(17);
                    assertThat(results.stream().filter(x -> x.state().equals("FAILED"))).hasSize(1);
                    assertThat(results.stream().filter(x -> x.state().equals("PENDING"))).hasSize(2)
                            .allSatisfy(result -> assertThat(result.next()).isEqualTo(DUE.getEpochSecond() + 60));
                    assertThat(provider.complete).hasSize(20);
                    assertThat(provider.calls.get()).isEqualTo(20);
                    scheduler.sendDue();
                    assertThat(provider.calls.get()).isEqualTo(20);
                    assertThat(provider.peak.get()).isEqualTo(workers);
                    if (round > 0) {
                        long p95 = provider.complete.values().stream().sorted().skip(18).findFirst().orElseThrow();
                        System.out.printf("REMINDER_WORKER round=%d workers=%d batch_ms=%d completion_p95_ms=%d provider_ms=%d peak=%d sent=17 retry=2 rejected=1 duplicate=0%n",
                                round, workers, duration, p95, millis(provider.providerNanos.get()), provider.peak.get());
                    }
                }
            }
        }
    }

    private static long millis(long nanos) {
        return nanos / 1_000_000;
    }

    private record Result(String state, long next, int attempts) {}

    static class Provider {
        final Map<Long, Long> complete = new ConcurrentHashMap<>();
        final AtomicInteger active = new AtomicInteger();
        final AtomicInteger calls = new AtomicInteger();
        final AtomicInteger peak = new AtomicInteger();
        final AtomicLong providerNanos = new AtomicLong();
        volatile long started;

        void reset() {
            complete.clear();
            calls.set(0);
            peak.set(0);
            providerNanos.set(0);
            started = System.nanoTime();
        }

        ResendMail.Result send(ReminderJobs.Job job) throws InterruptedException {
            calls.incrementAndGet();
            int running = active.incrementAndGet();
            peak.accumulateAndGet(running, Math::max);
            long start = System.nanoTime();
            try {
                Thread.sleep(job.campaignName().equals("fixture-0") ? 350 : 60);
                return switch (job.campaignName()) {
                    case "fixture-17", "fixture-18" -> ResendMail.Result.RETRY;
                    case "fixture-19" -> ResendMail.Result.REJECTED;
                    default -> ResendMail.Result.ACCEPTED;
                };
            } finally {
                long now = System.nanoTime();
                providerNanos.addAndGet(now - start);
                complete.put(job.id(), millis(now - started));
                active.decrementAndGet();
            }
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class ProviderFixture {
        @Bean @Primary Clock fixtureClock() { return Clock.fixed(DUE, ZoneOffset.UTC); }
        @Bean Provider provider() { return new Provider(); }
        @Bean @Primary ResendMail syntheticMail(Provider provider) {
            var mail = mock(ResendMail.class);
            when(mail.configured()).thenReturn(true);
            when(mail.allows(anyString())).thenReturn(true);
            when(mail.send(any())).thenAnswer(call -> provider.send(call.getArgument(0)));
            return mail;
        }
    }
}
