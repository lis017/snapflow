package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringSerializer;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

class SearchBulkheadIT {
    private static final String TOPIC = "snapflow.reminder.outcomes.v1";
    private static final String GROUP = "bulkhead-fixture";
    private static final String TOKEN = "bulkhead-synthetic";
    private static final String QUERY = "/operations/events?q=provider&limit=50";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private record Reply(int status, long millis) {}

    @Test
    void bodyStallSeparatesSearchLivenessAndProjection() throws Exception {
        boolean guarded = Boolean.getBoolean("search.lab.guarded");
        try (var kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"));
             var elastic = new GenericContainer<>("docker.elastic.co/elasticsearch/elasticsearch:8.19.0")
                     .withExposedPorts(9200).withEnv("discovery.type", "single-node")
                     .withEnv("xpack.security.enabled", "false").withEnv("ES_JAVA_OPTS", "-Xms512m -Xmx512m")
                     .waitingFor(Wait.forHttp("/_cluster/health")).withStartupTimeout(Duration.ofMinutes(2))) {
            kafka.start();
            elastic.start();
            String upstream = "http://" + elastic.getHost() + ":" + elastic.getMappedPort(9200);
            Map<String, Object> settings = Map.of("bootstrap.servers", kafka.getBootstrapServers());
            try (var admin = Admin.create(settings);
                 var producer = new KafkaProducer<String, String>(settings, new StringSerializer(), new StringSerializer());
                 var proxy = new SlowProxy(upstream)) {
                admin.createTopics(List.of(new NewTopic(TOPIC, 1, (short) 1))).all().get(15, TimeUnit.SECONDS);
                try (var context = start(kafka, proxy, guarded)) {
                    String endpoint = endpoint(context);
                    await(() -> request(endpoint + "/readyz", 1000).join().status() == 200);
                    send(producer, UUID.randomUUID());
                    waitOffset(admin, 1);
                    assertThat(request(endpoint + QUERY, 3000).join().status()).isEqualTo(200);
                    for (int round = 1; round <= 3; round++) {
                        runTrial(guarded, endpoint, proxy, producer, admin, round);
                    }
                }
                try (var restarted = start(kafka, proxy, guarded)) {
                    await(() -> request(endpoint(restarted) + "/readyz", 1000).join().status() == 200);
                    waitOffset(admin, 7);
                    HTTP.send(HttpRequest.newBuilder(URI.create(upstream + "/" + ElasticReminderIndex.ALIAS + "/_refresh"))
                            .POST(HttpRequest.BodyPublishers.noBody()).build(), HttpResponse.BodyHandlers.discarding());
                    var result = HTTP.send(HttpRequest.newBuilder(URI.create(endpoint(restarted) + QUERY))
                            .header("X-Operations-Token", TOKEN).build(), HttpResponse.BodyHandlers.ofString());
                    assertThat(result.statusCode()).isEqualTo(200);
                    assertThat(JSON.readTree(result.body()).size()).isEqualTo(4);
                    System.out.println("SEARCH_RESTART kafka_records=7 unique_documents=4");
                }
            }
        }
    }

    private static void runTrial(boolean guarded, String endpoint, SlowProxy proxy, KafkaProducer<String, String> producer,
                                 Admin admin, int round) throws Exception {
        proxy.calls.set(0);
        proxy.slow = true;
        var searches = new ArrayList<CompletableFuture<Reply>>();
        for (int i = 0; i < 8; i++) searches.add(request(endpoint + QUERY, 4500));
        await(() -> proxy.calls.get() >= (guarded ? 2 : 8));
        var event = UUID.randomUUID();
        send(producer, event);
        send(producer, event);
        var health = new ArrayList<CompletableFuture<Reply>>();
        for (int i = 0; i < 12; i++) {
            health.add(request(endpoint + "/livez", 250));
            Thread.sleep(45);
        }
        waitOffset(admin, 1 + round * 2L);
        var searchReplies = searches.stream().map(CompletableFuture::join).toList();
        long healthy = health.stream().map(CompletableFuture::join).filter(r -> r.status == 200).count();
        long rejected = searchReplies.stream().filter(r -> r.status == 503).count();
        assertThat(proxy.calls.get()).isEqualTo(guarded ? 2 : 8);
        if (guarded) {
            assertThat(healthy).isEqualTo(12);
            assertThat(rejected).isEqualTo(8);
        } else {
            assertThat(healthy).isLessThan(12);
            assertThat(rejected).isZero();
        }
        long p95 = searchReplies.stream().mapToLong(Reply::millis).max().orElseThrow();
        proxy.slow = false;
        assertThat(request(endpoint + QUERY, 3000).join().status()).isEqualTo(200);
        System.out.printf("SEARCH_BULKHEAD round=%d guarded=%b live=%d live_total=12 search_503=%d upstream_calls=%d search_p95_ms=%d projected_offset=%d%n",
                round, guarded, healthy, rejected, proxy.calls.get(), p95, 1 + round * 2);
    }

    private static ConfigurableApplicationContext start(KafkaContainer kafka, SlowProxy proxy, boolean guarded) {
        return new SpringApplicationBuilder(OpsSearchApplication.class).run("--server.port=0", "--server.tomcat.threads.max=8",
                "--server.tomcat.threads.min-spare=2", "--app.search.token=" + TOKEN, "--app.elastic.url=" + proxy.address(),
                "--spring.kafka.bootstrap-servers=" + kafka.getBootstrapServers(), "--spring.kafka.consumer.group-id=" + GROUP,
                "--app.search.max-concurrent=" + (guarded ? 2 : 8), "--app.search.deadline=" + (guarded ? "300ms" : "3s"));
    }

    private static String endpoint(ConfigurableApplicationContext context) {
        return "http://127.0.0.1:" + context.getEnvironment().getRequiredProperty("local.server.port");
    }

    private static void send(KafkaProducer<String, String> producer, UUID id) throws Exception {
        var event = JSON.writeValueAsString(Map.of("id", id, "kind", "VISIT", "reason", "PROVIDER_RETRY",
                "attempt", 1, "occurredAt", 1_800_000_000));
        producer.send(new ProducerRecord<>(TOPIC, "VISIT", event)).get(8, TimeUnit.SECONDS);
    }

    private static void waitOffset(Admin admin, long expected) throws Exception {
        await(() -> {
            var offset = admin.listConsumerGroupOffsets(GROUP).partitionsToOffsetAndMetadata().get(3, TimeUnit.SECONDS)
                    .get(new TopicPartition(TOPIC, 0));
            return offset != null && offset.offset() == expected;
        });
    }

    private static void await(Callable<Boolean> condition) throws Exception {
        long start = System.nanoTime();
        while (millis(start) < 15_000) {
            if (condition.call()) return;
            Thread.sleep(25);
        }
        throw new AssertionError("Search fixture did not converge");
    }

    private static long millis(long start) { return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start); }

    private static CompletableFuture<Reply> request(String url, int timeout) {
        long start = System.nanoTime();
        return HTTP.sendAsync(HttpRequest.newBuilder(URI.create(url)).header("X-Operations-Token", TOKEN).build(),
                        HttpResponse.BodyHandlers.discarding())
                .orTimeout(timeout, TimeUnit.MILLISECONDS)
                .handle((response, failure) -> new Reply(failure == null ? response.statusCode() : 0, millis(start)));
    }

    private static class SlowProxy implements AutoCloseable {
        final HttpServer server;
        final String upstream;
        final ExecutorService peers = Executors.newVirtualThreadPerTaskExecutor();
        final AtomicInteger calls = new AtomicInteger();
        volatile boolean slow;
        SlowProxy(String upstream) throws IOException {
            this.upstream = upstream;
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.setExecutor(peers);
            server.createContext("/", this::handle);
            server.start();
        }
        String address() { return "http://127.0.0.1:" + server.getAddress().getPort(); }
        void handle(HttpExchange exchange) {
            try (exchange) {
                boolean stall = slow && exchange.getRequestURI().getPath().endsWith("/_search");
                var target = HttpRequest.newBuilder(URI.create(upstream + exchange.getRequestURI()))
                        .header("Content-Type", "application/json")
                        .method(exchange.getRequestMethod(), HttpRequest.BodyPublishers.ofByteArray(exchange.getRequestBody().readAllBytes()));
                var response = HTTP.send(target.build(), HttpResponse.BodyHandlers.ofByteArray());
                if (exchange.getRequestMethod().equals("HEAD")) {
                    exchange.sendResponseHeaders(response.statusCode(), -1);
                } else {
                    byte[] body = response.body();
                    exchange.sendResponseHeaders(response.statusCode(), body.length);
                    if (stall && body.length > 1) {
                        exchange.getResponseBody().write(body[0]);
                        exchange.getResponseBody().flush();
                        calls.incrementAndGet();
                        Thread.sleep(1400);
                        exchange.getResponseBody().write(body, 1, body.length - 1);
                    } else exchange.getResponseBody().write(body);
                }
            } catch (IOException cancelled) {
                // A cancelled downstream response can close the client connection before it is complete.
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
            }
        }
        @Override public void close() {
            server.stop(0);
            peers.shutdownNow();
        }
    }
}
