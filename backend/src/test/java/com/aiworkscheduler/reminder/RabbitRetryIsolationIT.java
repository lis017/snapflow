package com.aiworkscheduler.reminder;

import com.aiworkscheduler.SchedulerApplication;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.dao.TransientDataAccessResourceException;
import org.springframework.jdbc.core.simple.JdbcClient;
import io.micrometer.core.instrument.MeterRegistry;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.containers.RabbitMQContainer;
import org.testcontainers.utility.DockerImageName;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;

class RabbitRetryIsolationIT {
    private static final int NORMAL = 48;

    @Test
    void compareNormalReceiptsUnderSameRetryBudget() throws Exception {
        String[] modes = System.getProperty("rabbit.lab.plan", "inline,delayed,delayed,inline,inline,delayed").split(",");
        try (var mysql = new MySQLContainer<>("mysql:8.4.13");
             var rabbit = new RabbitMQContainer(DockerImageName.parse("rabbitmq:4.2.4-management-alpine"))) {
            mysql.start();
            rabbit.start();
            for (int i = 0; i < modes.length; i++) runTrial(i + 1, modes[i], i == modes.length - 1, mysql, rabbit);
        }
    }

    private void runTrial(int trial, String mode, boolean last, MySQLContainer<?> mysql, RabbitMQContainer rabbit) throws Exception {
        try (var context = new SpringApplicationBuilder(SchedulerApplication.class, Fixture.class).run(
                "--spring.config.location=file:src/main/resources/application.properties",
                "--spring.datasource.url=" + mysql.getJdbcUrl(), "--spring.datasource.username=" + mysql.getUsername(),
                "--spring.datasource.password=" + mysql.getPassword(), "--server.port=-1",
                "--app.reminders.scheduler-enabled=false", "--app.reminder-events.initial-delay=PT1H",
                "--app.reminder-events.mode=rabbit", "--app.reminder-events.rabbit-inline-retry=" + mode.equals("inline"),
                "--spring.rabbitmq.addresses=" + rabbit.getAmqpUrl(),
                "--spring.rabbitmq.listener.simple.prefetch=1", "--spring.rabbitmq.listener.simple.concurrency=1",
                "--spring.rabbitmq.listener.simple.retry.initial-interval=1s",
                "--spring.rabbitmq.listener.simple.retry.multiplier=1")) {
            var jdbc = context.getBean(JdbcClient.class);
            TrialProjection projection = org.springframework.test.util.AopTestUtils.getUltimateTargetObject(context.getBean(TrialProjection.class));
            var wire = context.getBean(ReminderEventWire.class);
            var template = context.getBean(RabbitTemplate.class);
            var json = context.getBean(ObjectMapper.class);
            jdbc.sql("DELETE FROM reminder_event_receipt").update();
            await(() -> template.execute(channel -> channel.queueDeclarePassive(RabbitReminderEvents.QUEUE).getConsumerCount()) == 1);

            var ids = IntStream.range(0, NORMAL).mapToObj(index -> UUID.randomUUID()).toList();
            var published = new ConcurrentHashMap<UUID, Long>();
            long started = System.nanoTime();
            publish(wire, json, projection.temporary);
            publish(wire, json, projection.persistent);
            for (var id : ids) {
                published.put(id, System.nanoTime());
                publish(wire, json, id);
            }
            var quarantine = template.receive(RabbitReminderEvents.DEAD, 8000);
            assertThat(quarantine).isNotNull();
            long quarantineMs = elapsed(started);
            if (mode.equals("delayed")) {
                assertThat(String.valueOf((Object) quarantine.getMessageProperties().getHeader("snapflow-quarantine-reason")))
                        .isEqualTo("RETRY_EXHAUSTED");
            }
            assertThat(ReminderEventRelay.decode(json, new String(quarantine.getBody(), java.nio.charset.StandardCharsets.UTF_8))
                    .id()).isEqualTo(projection.persistent);
            await(() -> projection.completed.keySet().containsAll(ids) && projection.completed.containsKey(projection.temporary));

            long recoveredMs = TimeUnit.NANOSECONDS.toMillis(projection.completed.get(projection.temporary) - started);
            var durations = ids.stream().map(id -> TimeUnit.NANOSECONDS.toMicros(
                    projection.completed.get(id) - published.get(id))).sorted().toList();
            long p95Micros = durations.get((int) Math.ceil(NORMAL * 0.95) - 1);
            assertThat(projection.calls.get(projection.temporary)).isEqualTo(2);
            assertThat(projection.calls.get(projection.persistent)).isEqualTo(3);
            publish(wire, json, projection.temporary);
            await(() -> projection.successfulCalls.getOrDefault(projection.temporary, 0) == 2);
            assertThat(jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt").query(Integer.class).single())
                    .isEqualTo(NORMAL + 1);
            System.out.println("RABBIT_RETRY " + json.writeValueAsString(Map.of(
                    "trial", trial, "mode", mode, "normal", NORMAL, "normalP95Micros", p95Micros,
                    "recoveryMs", recoveredMs, "quarantineMs", quarantineMs, "receipts", NORMAL + 1,
                    "duplicateRows", 0)));
            if (last && mode.equals("delayed")) {
                var registry = context.getBean(MeterRegistry.class);
                var failed = registry.counter("snapflow.reminder.rabbit.handoff", "result", "failed");
                assertThat(failed.count()).isZero();
                template.execute(channel -> channel.queueDelete(RabbitReminderEvents.DELAY));
                publish(wire, json, projection.missingRoute);
                await(() -> failed.count() == 1 && projection.completed.containsKey(projection.missingRoute));
                assertThat(projection.calls.get(projection.missingRoute)).isEqualTo(2);
                assertThat(jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt WHERE event_id=:id")
                        .param("id", projection.missingRoute.toString()).query(Integer.class).single()).isEqualTo(1);
                System.out.println("RABBIT_HANDOFF unresolved_route=1 original_redelivered=1 unique_receipts=1");
            }
        }
    }

    private static void publish(ReminderEventWire wire, ObjectMapper json, UUID id) throws Exception {
        var event = new ReminderOutbox.Event(id, ReminderPolicy.Kind.VISIT, ReminderOutbox.Reason.ACCEPTED, 1, 600);
        wire.publish("VISIT", json.writeValueAsString(event));
    }

    private static long elapsed(long start) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
    }

    private static void await(BooleanSupplier condition) throws InterruptedException {
        long start = System.nanoTime();
        while (elapsed(start) < 10_000) {
            if (condition.getAsBoolean()) return;
            Thread.sleep(30);
        }
        throw new AssertionError("Rabbit receipt did not converge");
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class Fixture {
        @Bean
        @Primary
        TrialProjection trialProjection(JdbcClient jdbc, Clock clock) {
            return new TrialProjection(jdbc, clock);
        }
    }

    static class TrialProjection extends ReminderOutbox {
        final UUID temporary = UUID.randomUUID();
        final UUID persistent = UUID.randomUUID();
        final UUID missingRoute = UUID.randomUUID();
        final Map<UUID, Integer> calls = new ConcurrentHashMap<>();
        final Map<UUID, Integer> successfulCalls = new ConcurrentHashMap<>();
        final Map<UUID, Long> completed = new ConcurrentHashMap<>();

        TrialProjection(JdbcClient jdbc, Clock clock) {
            super(jdbc, clock, "rabbit");
        }

        @Override
        void receive(Event event) {
            int count = calls.merge(event.id(), 1, Integer::sum);
            if (event.id().equals(persistent) || ((event.id().equals(temporary) || event.id().equals(missingRoute)) && count == 1)) {
                throw new TransientDataAccessResourceException("synthetic projection outage");
            }
            super.receive(event);
            successfulCalls.merge(event.id(), 1, Integer::sum);
            completed.putIfAbsent(event.id(), System.nanoTime());
        }
    }
}
