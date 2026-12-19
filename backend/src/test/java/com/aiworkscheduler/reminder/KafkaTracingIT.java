package com.aiworkscheduler.reminder;

import com.aiworkscheduler.SchedulerApplication;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.sdk.trace.ReadWriteSpan;
import io.opentelemetry.sdk.trace.ReadableSpan;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.SpanProcessor;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

class KafkaTracingIT {
    @Test
    void receiptFailureAndReplayKeepEventBoundaries() throws Exception {
        String mode = System.getProperty("trace.lab.mode", "sampled");
        assertThat(mode).isIn("off", "sampled", "unsampled");
        boolean tracing = !mode.equals("off");
        boolean sampled = mode.equals("sampled");
        try (var kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"));
             var mysql = new MySQLContainer<>("mysql:8.4.13");
             var sink = new OtlpSink()) {
            kafka.start();
            mysql.start();
            try (var context = new SpringApplicationBuilder(SchedulerApplication.class, TraceFixture.class).run(
                    "--spring.config.location=file:src/main/resources/application.properties",
                    "--spring.datasource.url=" + mysql.getJdbcUrl(), "--spring.datasource.username=" + mysql.getUsername(),
                    "--spring.datasource.password=" + mysql.getPassword(), "--server.port=-1",
                    "--app.reminders.scheduler-enabled=false", "--app.reminder-events.initial-delay=PT1H",
                    "--app.reminder-events.mode=kafka", "--spring.kafka.bootstrap-servers=" + kafka.getBootstrapServers(),
                    "--app.reminder-events.kafka-observation=" + tracing, "--management.tracing.enabled=" + tracing,
                    "--management.otlp.tracing.export.enabled=" + tracing, "--management.otlp.tracing.endpoint=" + sink.endpoint(),
                    "--management.tracing.sampling.probability=" + (sampled ? 1 : 0))) {
                var jdbc = context.getBean(JdbcClient.class);
                var wire = context.getBean(ReminderEventWire.class);
                var mapper = context.getBean(ObjectMapper.class);
                var retries = context.getBean(DefaultErrorHandler.class);
                var probe = context.getBean(TraceProbe.class);
                var failPoint = new AtomicReference<FailurePoint>();
                retries.setRetryListeners((record, error, attempt) -> {
                    var current = failPoint.get();
                    if (current != null && String.valueOf(record.value()).contains(current.id().toString())) {
                        current.firstFailure().countDown();
                    }
                });
                for (int round = 1; round <= 3; round++) {
                    var target = event();
                    var before = event();
                    var after = event();
                    var firstFailure = new CountDownLatch(1);
                    failPoint.set(new FailurePoint(target.id(), firstFailure));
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
                    var headers = headers(kafka, events);
                    var present = headers.values().stream().filter(header -> !header.isEmpty()).count();
                    int links = 0;
                    int errors = 0;
                    if (tracing) assertThat(headers.values()).allSatisfy(header -> assertThat(header)
                            .matches("00-[0-9a-f]{32}-[0-9a-f]{16}-" + (sampled ? "01" : "00")));
                    else assertThat(present).isZero();
                    if (sampled) {
                        assertThat(headers.values().stream().map(TraceParent::parse).map(TraceParent::traceId).distinct()).hasSize(3);
                        for (var event : events) {
                            var parent = TraceParent.parse(headers.get(event.id()));
                            var spans = probe.spans.stream().filter(span -> span.getTraceId().equals(parent.traceId())).toList();
                            assertThat(spans.stream().filter(s -> s.getKind() == SpanKind.PRODUCER))
                                    .singleElement().satisfies(s -> assertThat(s.getSpanId()).isEqualTo(parent.spanId()));
                            var consumers = spans.stream().filter(s -> s.getKind() == SpanKind.CONSUMER).toList();
                            assertThat(consumers).isNotEmpty().allSatisfy(span -> {
                                assertThat(span.getParentSpanId()).isEqualTo(parent.spanId());
                                assertThat(span.getAttributes().toString()).doesNotContain(event.id().toString());
                                assertThat(span.getEvents().toString()).doesNotContain(event.id().toString());
                            });
                            assertThat(consumers.stream().filter(s -> s.getStatus().getStatusCode() != StatusCode.ERROR))
                                    .hasSize(1);
                            var failures = consumers.stream().filter(s -> s.getStatus().getStatusCode() == StatusCode.ERROR).count();
                            if (event == target) assertThat(failures).isGreaterThanOrEqualTo(1);
                            else assertThat(failures).isZero();
                            errors += (int) failures;
                            links += consumers.size();
                        }
                    }
                    System.out.printf("KAFKA_TRACE round=%d mode=%s events=3 headers=%d consumer_links=%d error_spans=%d failed_receipt=1 recovered_receipt=1 duplicates=0%n",
                            round, mode, present, links, errors);
                }
                if (tracing) {
                    var flushed = context.getBean(SdkTracerProvider.class).forceFlush().join(10, TimeUnit.SECONDS);
                    assertThat(flushed.isSuccess()).isTrue();
                }
                if (sampled) {
                    assertThat(sink.bytes.get()).isPositive();
                    assertThat(sink.formats).allSatisfy(format -> assertThat(format).startsWith("application/x-protobuf"));
                } else {
                    assertThat(probe.spans).isEmpty();
                    assertThat(sink.bytes.get()).isZero();
                }
                System.out.printf("KAFKA_EXPORT mode=%s sdk_spans=%d otlp_posts=%d otlp_body_bytes=%d%n",
                        mode, probe.spans.size(), sink.formats.size(), sink.bytes.get());
                if (sampled) {
                    // A permanent collector rejection must stay outside the consumer's transaction.
                    sink.status.set(400);
                    var event = event();
                    wire.publish(event.kind().name(), mapper.writeValueAsString(event));
                    await(() -> received(jdbc, event.id()));
                    context.getBean(SdkTracerProvider.class).forceFlush().join(10, TimeUnit.SECONDS);
                    await(() -> sink.rejected.get() > 0);
                    assertThat(jdbc.sql("SELECT COUNT(*) FROM reminder_event_receipt").query(Integer.class).single())
                            .isEqualTo(10);
                    System.out.printf("KAFKA_EXPORT_FAULT status=400 rejected_posts=%d durable_receipt=1%n", sink.rejected.get());
                }
            }
        }
    }

    private static Map<UUID, String> headers(KafkaContainer kafka, List<ReminderOutbox.Event> events) {
        try (var consumer = new KafkaConsumer<String, String>(Map.of(
                "bootstrap.servers", kafka.getBootstrapServers(), "group.id", "trace-probe-" + UUID.randomUUID(),
                "auto.offset.reset", "earliest"), new StringDeserializer(), new StringDeserializer())) {
            consumer.subscribe(List.of(KafkaReminderEvents.TOPIC));
            var found = new HashMap<UUID, String>();
            await(() -> {
                for (var record : consumer.poll(Duration.ofMillis(250))) {
                    for (var event : events) {
                        if (record.value().contains(event.id().toString())) {
                            var header = record.headers().lastHeader("traceparent");
                            found.put(event.id(), header == null ? "" : new String(header.value(), StandardCharsets.UTF_8));
                        }
                    }
                }
                return found.size() == events.size();
            });
            return found;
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

    private record FailurePoint(UUID id, CountDownLatch firstFailure) {}

    private record TraceParent(String traceId, String spanId) {
        static TraceParent parse(String header) {
            String[] fields = header.split("-");
            return new TraceParent(fields[1], fields[2]);
        }
    }

    static class TraceProbe implements SpanProcessor {
        private final List<SpanData> spans = new CopyOnWriteArrayList<>();
        @Override public void onStart(Context context, ReadWriteSpan span) {}
        @Override public boolean isStartRequired() { return false; }
        @Override public boolean isEndRequired() { return true; }
        @Override public void onEnd(ReadableSpan span) { spans.add(span.toSpanData()); }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class TraceFixture {
        @Bean TraceProbe traceProbe() { return new TraceProbe(); }
    }

    static class OtlpSink implements AutoCloseable {
        final HttpServer server;
        final AtomicInteger bytes = new AtomicInteger();
        final AtomicInteger status = new AtomicInteger(200);
        final AtomicInteger rejected = new AtomicInteger();
        final List<String> formats = new CopyOnWriteArrayList<>();
        OtlpSink() throws IOException {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/v1/traces", exchange -> {
                bytes.addAndGet(exchange.getRequestBody().readAllBytes().length);
                formats.add(exchange.getRequestHeaders().getFirst("Content-Type"));
                int response = status.get();
                if (response != 200) rejected.incrementAndGet();
                exchange.sendResponseHeaders(response, -1);
                exchange.close();
            });
            server.start();
        }
        String endpoint() { return "http://127.0.0.1:" + server.getAddress().getPort() + "/v1/traces"; }
        @Override public void close() { server.stop(0); }
    }
}
