package com.aiworkscheduler.reminder;

import com.aiworkscheduler.SchedulerApplication;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.containers.RabbitMQContainer;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.Duration;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@Execution(ExecutionMode.CONCURRENT)
class ReminderBrokerIT {
    static final MySQLContainer<?> MYSQL = new MySQLContainer<>("mysql:8.4.13");
    private static final CyclicBarrier OVERLAP = Boolean.getBoolean("broker.it.overlap") ? new CyclicBarrier(2) : null;
    // Both applications configure the same JVM Logback context during startup and cleanup.
    private static final Object CONTEXT_LIFECYCLE = new Object();

    @BeforeAll
    static void startDatabase() throws SQLException {
        long start = System.nanoTime();
        MYSQL.start();
        System.out.printf("BROKER_IT phase=mysql_start elapsed_ms=%d%n", millisSince(start));
        long provisioning = System.nanoTime();
        try (var admin = DriverManager.getConnection(MYSQL.getJdbcUrl(), "root", MYSQL.getPassword());
             var statement = admin.createStatement()) {
            for (String schema : List.of("brokerkafka", "brokerrabbit")) {
                statement.execute("CREATE DATABASE " + schema);
                try (var user = admin.prepareStatement("CREATE USER '" + schema + "'@'%' IDENTIFIED BY ?")) {
                    user.setString(1, MYSQL.getPassword());
                    user.executeUpdate();
                }
                statement.execute("GRANT ALL PRIVILEGES ON " + schema + ".* TO '" + schema + "'@'%'");
            }
        }
        verifyGrants("brokerkafka", "brokerrabbit");
        verifyGrants("brokerrabbit", "brokerkafka");
        System.out.printf("BROKER_IT phase=schema_provision elapsed_ms=%d%n", millisSince(provisioning));
    }

    @AfterAll
    static void stopDatabase() {
        MYSQL.stop();
    }

    private static String jdbcUrl(String schema) {
        return MYSQL.getJdbcUrl().replace("/" + MYSQL.getDatabaseName(), "/" + schema);
    }

    private static void verifyGrants(String schema, String otherSchema) throws SQLException {
        try (var connection = DriverManager.getConnection(jdbcUrl(schema), schema, MYSQL.getPassword())) {
            assertThatThrownBy(() -> connection.setCatalog(otherSchema))
                    .isInstanceOfSatisfying(SQLException.class, error -> assertThat(error.getErrorCode()).isEqualTo(1044));
        }
    }

    @Test
    void kafkaRecoversAndReplaysWithoutDuplicateReceipts() throws Exception {
        try (var kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"))) {
            startBroker("kafka", kafka);
            compare("kafka", kafka, "--spring.kafka.bootstrap-servers=" + kafka.getBootstrapServers());
        }
    }

    @Test
    void rabbitRecoversAndDeadLettersInvalidPayload() throws Exception {
        try (var rabbit = new RabbitMQContainer(DockerImageName.parse("rabbitmq:4.2.4-management-alpine"))) {
            startBroker("rabbit", rabbit);
            compare("rabbit", rabbit, "--spring.rabbitmq.addresses=" + rabbit.getAmqpUrl());
        }
    }

    private static void startBroker(String mode, GenericContainer<?> broker) {
        long start = System.nanoTime();
        broker.start();
        System.out.printf("BROKER_IT phase=broker_start mode=%s elapsed_ms=%d%n", mode, millisSince(start));
    }

    private static void rendezvous() throws Exception {
        if (OVERLAP != null) OVERLAP.await(45, TimeUnit.SECONDS);
    }

    private void compare(String mode, GenericContainer<?> broker, String brokerAddress) throws Exception {
        long start = System.nanoTime();
        String schema = "broker" + mode;
        var context = startContext(mode, schema, brokerAddress);
        try (AutoCloseable closeContext = () -> {
            synchronized (CONTEXT_LIFECYCLE) {
                context.close();
            }
        }) {
            var jdbc = context.getBean(JdbcClient.class);
            var jobs = context.getBean(ReminderJobs.class);
            var outbox = context.getBean(ReminderOutbox.class);
            var wire = context.getBean(ReminderEventWire.class);
            var relay = context.getBean(ReminderEventRelay.class);
            var json = context.getBean(ObjectMapper.class);
            var tx = new TransactionTemplate(context.getBean(PlatformTransactionManager.class));

            assertThat(receiptCount(jdbc)).isZero();
            assertThat(outbox.pending()).isEmpty();
            rendezvous();
            var kind = ReminderPolicy.Kind.values()[0];
            long now = context.getBean(java.time.Clock.class).instant().getEpochSecond();
            int before = receiptCount(jdbc);
            String fixture = UUID.randomUUID().toString();
            jdbc.sql("INSERT INTO app_user (email, password_hash) VALUES (:email, 'synthetic')")
                    .param("email", fixture + "@example.test").update();
            // Query by unique fixture so the next operations do not depend on auto-increment offsets.
            long accountId = jdbc.sql("SELECT id FROM app_user WHERE email = :email")
                    .param("email", fixture + "@example.test").query(Long.class).single();
            jdbc.sql("INSERT INTO campaign (owner_id, name, status) VALUES (:id, 'synthetic', 'SELECTED')")
                    .param("id", accountId).update();
            long campaign = jdbc.sql("SELECT id FROM campaign WHERE owner_id = :id").param("id", accountId)
                    .query(Long.class).single();
            for (int i = 0; i < 2; i++) {
                jobs.reconcile(campaign, "synthetic", "fixture@example.test", kind,
                        LocalDate.of(2027, 1, i + 1), now);
            }
            // Reconciliation cancels the earlier date. Restore both only for this matched test fixture.
            jdbc.sql("UPDATE email_reminder SET state='PENDING' WHERE campaign_id = :id").param("id", campaign).update();
            var ids = jdbc.sql("SELECT id FROM email_reminder WHERE campaign_id = :id ORDER BY id")
                    .param("id", campaign).query(Long.class).list();

            var client = broker.getDockerClient();
            var container = broker.getContainerId();
            if (broker instanceof RabbitMQContainer) {
                assertThat(broker.execInContainer("rabbitmqctl", "stop_app").getExitCode()).isZero();
            } else {
                client.pauseContainerCmd(container).exec();
            }
            long outageStart = System.nanoTime();
            var baseline = new ReminderOutbox.Event(UUID.randomUUID(), kind, ReminderOutbox.Reason.ACCEPTED, 1, now);
            try {
                tx.executeWithoutResult(status -> jobs.finish(jobs.lock(ids.getFirst()).orElseThrow(), "SENT", 1, now, ReminderOutbox.Reason.ACCEPTED));
                String baselineBody = json.writeValueAsString(baseline);
                assertThatThrownBy(() -> wire.publish(kind.name(), baselineBody)).isInstanceOf(Exception.class);
                assertThat(received(jdbc, baseline.id())).isFalse();
                context.getBean(ReminderDelivery.class).deliver(ids.getLast());
                assertThat(jdbc.sql("SELECT state FROM email_reminder WHERE id = :id")
                        .param("id", ids.getLast()).query(String.class).single()).isEqualTo("SENT");
                tx.executeWithoutResult(status -> {
                    outbox.record(kind, ReminderOutbox.Reason.PROVIDER_RETRY, 2, now);
                    status.setRollbackOnly();
                });
                rendezvous();
                var pending = outbox.pending();
                String database = jdbc.sql("SELECT DATABASE()").query(String.class).single();
                System.out.printf("BROKER_IT phase=pending mode=%s database=%s rows=%d%n", mode, database, pending.size());
                // Keep both transactions' committed rows visible until both tests have sampled them.
                rendezvous();
                assertThat(pending).as("outbox ownership at shared checkpoint").hasSize(1);
                relay.relay();
                assertThat(outbox.pending()).hasSize(1);
            } finally {
                if (broker instanceof RabbitMQContainer) {
                    assertThat(broker.execInContainer("rabbitmqctl", "start_app").getExitCode()).isZero();
                } else {
                    client.unpauseContainerCmd(container).exec();
                }
            }

            var event = outbox.pending().getFirst();
            long resumed = System.nanoTime();
            await(() -> {
                relay.relay();
                return outbox.pending().isEmpty() && received(jdbc, event.id());
            });
            long recoveredMs = millisSince(resumed);
            // A timed-out send can still arrive after unpause. Confirmed status and receipt are distinct.
            var after = receiptCount(jdbc);
            wire.publish(kind.name(), json.writeValueAsString(event));
            if (mode.equals("kafka")) {
                try (var replay = new KafkaConsumer<String, String>(Map.of(
                        "bootstrap.servers", ((KafkaContainer) broker).getBootstrapServers(),
                        "group.id", "replay-" + UUID.randomUUID(), "auto.offset.reset", "earliest"),
                        new StringDeserializer(), new StringDeserializer())) {
                    replay.subscribe(List.of(KafkaReminderEvents.TOPIC));
                    var copies = new java.util.concurrent.atomic.AtomicInteger();
                    await(() -> {
                        for (var record : replay.poll(Duration.ofMillis(250))) {
                            if (record.value().contains(event.id().toString())) copies.incrementAndGet();
                        }
                        return copies.get() >= 2;
                    });
                }
            } else {
                var rabbit = context.getBean(RabbitTemplate.class);
                wire.publish(kind.name(), "malformed fixture");
                await(() -> rabbit.receive(RabbitReminderEvents.DEAD) != null);
                client.pauseContainerCmd(container).exec();
                long frozen = System.nanoTime();
                try {
                    assertThatThrownBy(() -> wire.publish(kind.name(), "frozen fixture")).isInstanceOf(Exception.class);
                    assertThat(millisSince(frozen)).isLessThan(8_000);
                    System.out.printf("OPS rabbit_frozen_publish_failed_ms=%d%n", millisSince(frozen));
                } finally {
                    client.unpauseContainerCmd(container).exec();
                }
            }
            assertThat(jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt WHERE event_id = :id")
                    .param("id", event.id().toString()).query(Integer.class).single()).isEqualTo(1);
            System.out.printf("OPS mode=%s baseline_received=%d receipts_after_recovery=%d "
                            + "outbox_recovered=1 duplicate_receipt_rows=1 rollback_events=0 outage_ms=%d recovery_ms=%d%n",
                    mode, received(jdbc, baseline.id()) ? 1 : 0, after - before, TimeUnit.NANOSECONDS.toMillis(resumed - outageStart), recoveredMs);
        }
        System.out.printf("BROKER_IT phase=scenario mode=%s elapsed_ms=%d%n", mode, millisSince(start));
    }

    private static ConfigurableApplicationContext startContext(String mode, String schema, String brokerAddress) {
        synchronized (CONTEXT_LIFECYCLE) {
            return new SpringApplicationBuilder(SchedulerApplication.class, MailFixture.class).run(
                    "--spring.config.location=file:src/main/resources/application.properties",
                    "--spring.datasource.url=" + jdbcUrl(schema), "--spring.datasource.username=" + schema,
                    "--spring.datasource.password=" + MYSQL.getPassword(), "--server.port=-1",
                    "--app.reminders.scheduler-enabled=false", "--app.reminder-events.initial-delay=PT1H",
                    "--app.reminder-events.mode=" + mode, brokerAddress);
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class MailFixture {
        @Bean
        @Primary
        ResendMail syntheticMail() {
            var mail = mock(ResendMail.class);
            when(mail.configured()).thenReturn(true);
            when(mail.allows(anyString())).thenReturn(true);
            when(mail.send(any())).thenReturn(ResendMail.Result.ACCEPTED);
            return mail;
        }
    }

    private static boolean received(JdbcClient jdbc, UUID id) {
        return jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt WHERE event_id = :id")
                .param("id", id.toString()).query(Integer.class).single() == 1;
    }

    private static int receiptCount(JdbcClient jdbc) {
        return jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt").query(Integer.class).single();
    }

    private static long millisSince(long start) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
    }

    private static void await(BooleanSupplier condition) throws InterruptedException {
        long start = System.nanoTime();
        while (millisSince(start) < 20_000) {
            if (condition.getAsBoolean()) return;
            Thread.sleep(150);
        }
        throw new AssertionError("Operation did not converge within 20 seconds");
    }
}
