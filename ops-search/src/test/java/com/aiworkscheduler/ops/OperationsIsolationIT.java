package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.StringSerializer;
import org.junit.jupiter.api.Test;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.containers.Network;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class OperationsIsolationIT {
    private static final String TOPIC = "snapflow.reminder.outcomes.v1";
    private static final String GROUP = "snapflow-ops-search-v1";
    private static final int BATCH = 24;
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void primaryWritesSurviveSearchProcessLossAndBlockedIndexThenSearchReplays() throws Exception {
        try (var network = Network.newNetwork();
             var mysql = new MySQLContainer<>("mysql:8.4.13").withNetwork(network).withNetworkAliases("db");
             var kafka = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"))
                     .withNetwork(network).withNetworkAliases("kafka").withListener("kafka:19092");
             var elastic = new GenericContainer<>("docker.elastic.co/elasticsearch/elasticsearch:8.19.0")
                     .withNetwork(network).withNetworkAliases("elastic").withExposedPorts(9200)
                     .withEnv("discovery.type", "single-node").withEnv("xpack.security.enabled", "false")
                     .withEnv("ES_JAVA_OPTS", "-Xms512m -Xmx512m")
                     .waitingFor(Wait.forHttp("/_cluster/health")).withStartupTimeout(Duration.ofMinutes(2))) {
            mysql.start();
            kafka.start();
            elastic.start();
            String token = UUID.randomUUID().toString();
            try (var primary = new GenericContainer<>(System.getProperty("lab.app.image", "snapflow-operations:local"))
                         .withNetwork(network).withExposedPorts(8080).withEnv("SESSION_COOKIE_SECURE", "false")
                         .withEnv("DB_URL", "jdbc:mysql://db:3306/" + mysql.getDatabaseName() + "?allowPublicKeyRetrieval=true")
                         .withEnv("DB_USERNAME", mysql.getUsername()).withEnv("DB_PASSWORD", mysql.getPassword())
                         .withEnv("REMINDER_EVENTS_MODE", "kafka").withEnv("SPRING_KAFKA_BOOTSTRAP_SERVERS", "kafka:19092")
                         .withEnv("APP_REMINDER_EVENTS_POLL_DELAY", "PT0.25S")
                         .waitingFor(Wait.forHttp("/")).withStartupTimeout(Duration.ofMinutes(2));
                 var projection = search(network, token);
                 var db = DriverManager.getConnection(mysql.getJdbcUrl(), mysql.getUsername(), mysql.getPassword());
                 var admin = Admin.create(Map.of("bootstrap.servers", kafka.getBootstrapServers()))) {
                primary.start();
                projection.start();
                var primaryApi = new Client(url(primary, 8080));
                var searchApi = new Client(url(projection, 8090));
                var elasticApi = new Client(url(elastic, 9200));
                var actor = UUID.randomUUID() + "@example.test";
                var secret = UUID.randomUUID().toString();
                primaryApi.login(actor, secret);
                assertThat(searchApi.get("/operations/events?q=provider", "").statusCode()).isEqualTo(401);

                var sentinel = UUID.randomUUID();
                enqueue(db, sentinel);
                await(() -> count(searchApi, token) == 1 && offset(admin) == 1);
                long healthyP95 = primaryApi.registerBatch("healthy");
                projection.stop();
                long isolatedAt = System.nanoTime();
                long downP95 = primaryApi.registerBatch("search-down");
                var events = new ArrayList<UUID>();
                for (int i = 0; i < BATCH; i++) {
                    var id = UUID.randomUUID();
                    events.add(id);
                    enqueue(db, id);
                }
                await(() -> published(db) == BATCH + 1);
                assertThat(offset(admin)).isEqualTo(1);
                blockWrites(elasticApi, true);
                try (var recovering = search(network, token)) {
                    recovering.start();
                    var recoveredApi = new Client(url(recovering, 8090));
                    try {
                        await(() -> recovering.getLogs().contains("Index write failed with HTTP"));
                    } catch (AssertionError timedOut) {
                        System.err.println("blockedOffset=" + offset(admin) + " searchCount=" + count(recoveredApi, token));
                        System.err.println(recovering.getLogs().lines().skip(Math.max(0, recovering.getLogs().lines().count() - 80))
                                .collect(java.util.stream.Collectors.joining("\n")));
                        throw timedOut;
                    }
                    assertThat(offset(admin)).isEqualTo(1);
                    assertThat(count(recoveredApi, token)).isEqualTo(1);
                    long unblockedAt = System.nanoTime();
                    blockWrites(elasticApi, false);
                    await(() -> offset(admin) == BATCH + 1 && count(recoveredApi, token) == BATCH + 1);
                    long catchUpMs = millis(unblockedAt);
                    try (var producer = new KafkaProducer<String, String>(
                            Map.of("bootstrap.servers", kafka.getBootstrapServers(), "acks", "all"),
                            new StringSerializer(), new StringSerializer())) {
                        var replay = JSON.writeValueAsString(Map.of("id", events.getFirst(), "kind", "VISIT", "reason",
                                "PROVIDER_RETRY", "attempt", 1, "occurredAt", Instant.now().getEpochSecond(),
                                "unexpected", "synthetic-hidden-field"));
                        producer.send(new ProducerRecord<>(TOPIC, "VISIT", replay)).get(5, TimeUnit.SECONDS);
                    }
                    await(() -> offset(admin) == BATCH + 2);
                    var response = recoveredApi.get("/operations/events?q=provider&limit=50", token);
                    assertThat(response.statusCode()).isEqualTo(200);
                    assertThat(response.body()).doesNotContain("synthetic-hidden-field");
                    assertThat(JSON.readTree(response.body()).size()).isEqualTo(BATCH + 1);
                    System.out.println(JSON.writeValueAsString(Map.ofEntries(
                            Map.entry("healthyWrites", BATCH), Map.entry("writesWhileSearchStopped", BATCH),
                            Map.entry("healthyWriteP95Ms", healthyP95), Map.entry("isolatedWriteP95Ms", downP95),
                            Map.entry("outcomesPublishedWhileSearchStopped", BATCH), Map.entry("offsetWhileBlocked", 1),
                            Map.entry("catchUpMs", catchUpMs), Map.entry("isolationToRecoveredMs", millis(isolatedAt)),
                            Map.entry("uniqueDocuments", BATCH + 1), Map.entry("recordsConsumed", BATCH + 2))));
                }
            }
        }
    }

    private static GenericContainer<?> search(Network network, String token) {
        return new GenericContainer<>(System.getProperty("lab.search.image", "snapflow-ops-search:local"))
                .withNetwork(network).withExposedPorts(8090).withEnv("KAFKA_BOOTSTRAP_SERVERS", "kafka:19092")
                .withEnv("ELASTICSEARCH_URL", "http://elastic:9200")
                .withEnv("SEARCH_SESSION_TIMEOUT_MS", "6000").withEnv("SEARCH_HEARTBEAT_MS", "1000")
                .withEnv("OPS_SEARCH_TOKEN", token).waitingFor(Wait.forHttp("/readyz"))
                .withStartupTimeout(Duration.ofMinutes(2));
    }

    private static String url(GenericContainer<?> service, int port) {
        return "http://" + service.getHost() + ":" + service.getMappedPort(port);
    }

    private static int count(Client client, String token) throws Exception {
        var response = client.get("/operations/events?q=provider&kind=VISIT&limit=50", token);
        assertThat(response.statusCode()).isEqualTo(200);
        return JSON.readTree(response.body()).size();
    }

    private static void enqueue(java.sql.Connection db, UUID id) throws Exception {
        try (var insert = db.prepareStatement("""
                INSERT INTO reminder_outbox (id, kind, reason, attempt, occurred_at)
                VALUES (?, 'VISIT', 'PROVIDER_RETRY', 1, ?)
                """)) {
            insert.setString(1, id.toString());
            insert.setLong(2, Instant.now().getEpochSecond());
            assertThat(insert.executeUpdate()).isEqualTo(1);
        }
    }

    private static int published(java.sql.Connection db) throws Exception {
        try (var stmt = db.createStatement();
             var rows = stmt.executeQuery("SELECT COUNT(*) FROM reminder_outbox WHERE published_at IS NOT NULL")) {
            rows.next();
            return rows.getInt(1);
        }
    }

    private static long offset(Admin admin) throws Exception {
        var offsets = admin.listConsumerGroupOffsets(GROUP).partitionsToOffsetAndMetadata().get(3, TimeUnit.SECONDS);
        return offsets.values().stream().mapToLong(value -> value.offset()).sum();
    }

    private static void blockWrites(Client client, boolean blocked) throws Exception {
        var response = client.send("/" + ElasticReminderIndex.INDEX + "/_settings", "PUT",
                "{\"index.blocks.write\":" + blocked + "}", "application/json", "", "");
        assertThat(response.statusCode()).isEqualTo(200);
    }

    private static void await(Callable<Boolean> condition) throws Exception {
        long start = System.nanoTime();
        while (millis(start) < 30_000) {
            if (condition.call()) return;
            Thread.sleep(175);
        }
        throw new AssertionError("Timed out waiting for event projection");
    }

    private static long millis(long start) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
    }

    private static final class Client {
        private final String base;
        private final HttpClient http = HttpClient.newBuilder().cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL))
                .connectTimeout(Duration.ofSeconds(3)).build();
        private String csrfName = "";
        private String csrf = "";

        private Client(String base) { this.base = base; }

        private HttpResponse<String> get(String path, String token) throws Exception {
            return send(path, "GET", "", "", token, "");
        }

        private void login(String email, String password) throws Exception {
            refreshCsrf();
            var registration = JSON.writeValueAsString(Map.of("email", email, "password", password));
            assertThat(send("/api/auth/register", "POST", registration, "application/json", "", csrf).statusCode()).isEqualTo(201);
            var form = "email=" + URLEncoder.encode(email, StandardCharsets.UTF_8) + "&password=" + password;
            assertThat(send("/api/auth/login", "POST", form, "application/x-www-form-urlencoded", "", csrf).statusCode())
                    .isEqualTo(204);
            refreshCsrf();
        }

        private void refreshCsrf() throws Exception {
            var reply = JSON.readTree(get("/api/auth/csrf", "").body());
            csrfName = reply.path("headerName").asText();
            csrf = reply.path("token").asText();
            assertThat(csrf).isNotBlank();
        }

        private long registerBatch(String label) throws Exception {
            var durations = new ArrayList<Long>();
            for (int i = 0; i < BATCH; i++) {
                String name = label + "-" + i;
                String body = JSON.writeValueAsString(Map.of("name", name, "status", "APPLIED"));
                long start = System.nanoTime();
                var response = send("/api/campaigns", "POST", body, "application/json", "", csrf);
                durations.add(millis(start));
                assertThat(response.statusCode()).isEqualTo(201);
                assertThat(JSON.readTree(response.body()).path("name").asText()).isEqualTo(name);
            }
            durations.sort(Comparator.naturalOrder());
            return durations.get((int) Math.ceil(0.95 * BATCH) - 1);
        }

        private HttpResponse<String> send(String path, String method, String body, String media,
                                          String token, String csrfValue) throws Exception {
            var request = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(4));
            if (!media.isEmpty()) request.header("Content-Type", media);
            if (!token.isEmpty()) request.header("X-Operations-Token", token);
            if (!csrfValue.isEmpty()) request.header(csrfName, csrfValue);
            return http.send(request.method(method, body.isEmpty() ? HttpRequest.BodyPublishers.noBody()
                    : HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
        }
    }
}
