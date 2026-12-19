package com.aiworkscheduler.reminder;

import com.aiworkscheduler.SchedulerApplication;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

class KafkaTracingIT {
    @Test
    void receiptFailureAndReplayKeepEventBoundaries() throws Exception {
        try (var kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"));
             var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            kafka.start();
            mysql.start();
            try (var context = new SpringApplicationBuilder(SchedulerApplication.class).run(
                    "--spring.config.location=file:src/main/resources/application.properties",
                    "--spring.datasource.url=" + mysql.getJdbcUrl(), "--spring.datasource.username=" + mysql.getUsername(),
                    "--spring.datasource.password=" + mysql.getPassword(), "--server.port=-1",
                    "--app.reminders.scheduler-enabled=false", "--app.reminder-events.initial-delay=PT1H",
                    "--app.reminder-events.mode=kafka", "--spring.kafka.bootstrap-servers=" + kafka.getBootstrapServers())) {
                var jdbc = context.getBean(JdbcClient.class);
                var wire = context.getBean(ReminderEventWire.class);
                var mapper = context.getBean(ObjectMapper.class);
                var retries = context.getBean(DefaultErrorHandler.class);
                for (int round = 1; round <= 3; round++) {
                    var target = event();
                    var before = event();
                    var after = event();
                    var firstFailure = new CountDownLatch(1);
                    retries.setRetryListeners((record, error, attempt) -> {
                        if (String.valueOf(record.value()).contains(target.id().toString())) firstFailure.countDown();
                    });
                    wire.publish(before.kind().name(), mapper.writeValueAsString(before));
                    await(() -> received(jdbc, before.id()));
                    jdbc.sql("RENAME TABLE reminder_event_receipt TO lab_receipt_paused").update();
                    try {
                        wire.publish(target.kind().name(), mapper.writeValueAsString(target));
                        assertThat(firstFailure.await(18, TimeUnit.SECONDS)).isTrue();
                    } finally {
                        jdbc.sql("RENAME TABLE lab_receipt_paused TO reminder_event_receipt").update();
                    }
                    wire.publish(after.kind().name(), mapper.writeValueAsString(after));
                    await(() -> received(jdbc, target.id()) && received(jdbc, after.id()));
                    assertThat(jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt").query(Integer.class).single())
                            .isEqualTo(round * 3);
                    var events = List.of(before, target, after);
                    int headers = headers(kafka, events);
                    assertThat(headers).isZero();
                    System.out.printf("KAFKA_TRACE round=%d mode=baseline events=3 headers=%d failed_receipt=1 recovered_receipt=1 duplicates=0%n", round, headers);
                }
            }
        }
    }

    private static int headers(KafkaContainer kafka, List<ReminderOutbox.Event> events) {
        try (var consumer = new KafkaConsumer<String, String>(Map.of(
                "bootstrap.servers", kafka.getBootstrapServers(), "group.id", "trace-probe-" + UUID.randomUUID(),
                "auto.offset.reset", "earliest"), new StringDeserializer(), new StringDeserializer())) {
            consumer.subscribe(List.of(KafkaReminderEvents.TOPIC));
            var found = new java.util.HashMap<UUID, Boolean>();
            await(() -> {
                for (var record : consumer.poll(Duration.ofMillis(250))) {
                    for (var event : events) {
                        if (record.value().contains(event.id().toString())) {
                            found.put(event.id(), record.headers().lastHeader("traceparent") != null);
                        }
                    }
                }
                return found.size() == events.size();
            });
            return (int) found.values().stream().filter(v -> v).count();
        }
    }

    private static ReminderOutbox.Event event() {
        return new ReminderOutbox.Event(UUID.randomUUID(), ReminderPolicy.Kind.REAPPLY,
                ReminderOutbox.Reason.ACCEPTED, 1, 1_800_000_000L);
    }

    private static boolean received(JdbcClient jdbc, UUID id) {
        return jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt WHERE event_id=:id")
                .param("id", id.toString()).query(Integer.class).single() == 1;
    }

    private static void await(BooleanSupplier condition) {
        long end = System.nanoTime() + Duration.ofSeconds(15).toNanos();
        while (System.nanoTime() < end) {
            if (condition.getAsBoolean()) return;
            java.util.concurrent.locks.LockSupport.parkNanos(Duration.ofMillis(100).toNanos());
        }
        throw new AssertionError("Kafka trace fixture did not converge");
    }
}
