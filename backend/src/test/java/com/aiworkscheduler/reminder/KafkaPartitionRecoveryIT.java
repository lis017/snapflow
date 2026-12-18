package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.MemberDescription;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringSerializer;
import org.apache.kafka.common.utils.Utils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;

class KafkaPartitionRecoveryIT {
    private static final int PARTITIONS = 6;
    private static final int RESERVATIONS = 240;
    private static final int EVENTS = 3600;
    private static final int RATE = 180;
    private static final int LAG_BOUND = 48;
    private static final int HOT_PARTITION = Utils.toPositive(Utils.murmur2("VISIT".getBytes(StandardCharsets.UTF_8))) % PARTITIONS;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final List<String> WORKERS = List.of("worker-0", "worker-1", "worker-2");

    @TempDir Path temp;

    @Test
    void comparePartitionKeysAndRecoverFromHardConsumerExit() throws Exception {
        Path output = Path.of(System.getProperty("kafka.lab.output", "target/kafka-partition-proof.jsonl"));
        try (var broker = new KafkaContainer(DockerImageName.parse("apache/kafka:4.2.0"))
                     .withEnv("KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS", "0");
             var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            broker.start();
            mysql.start();
            try (var admin = Admin.create(Map.of("bootstrap.servers", broker.getBootstrapServers(),
                         "default.api.timeout.ms", 3000, "request.timeout.ms", 2000));
                 var db = DriverManager.getConnection(mysql.getJdbcUrl(), mysql.getUsername(), mysql.getPassword());
                 var setup = db.createStatement();
                 var log = Files.newBufferedWriter(output)) {
                setup.execute("""
                        CREATE TABLE lab_projection (
                            applied_order BIGINT AUTO_INCREMENT PRIMARY KEY,
                            id INT NOT NULL UNIQUE,
                            reservation_no INT NOT NULL,
                            sequence_no INT NOT NULL,
                            produced_ms BIGINT NOT NULL,
                            applied_ms BIGINT NOT NULL
                        )
                        """);
                setup.execute("CREATE TABLE lab_duplicates (singleton INT PRIMARY KEY, total INT NOT NULL)");
                int trial = 0;
                for (String mode : System.getProperty("kafka.lab.plan", "type,reservation,reservation,type,type,reservation").split(",")) {
                    setup.execute("TRUNCATE TABLE lab_projection");
                    setup.execute("DELETE FROM lab_duplicates");
                    setup.execute("INSERT INTO lab_duplicates VALUES (1, 0)");
                    try {
                        runTrial(++trial, mode, broker.getBootstrapServers(), mysql, admin, log, db);
                    } catch (Exception | AssertionError error) {
                        Path failed = temp.resolve(Integer.toString(trial));
                        for (String worker : WORKERS) {
                            Path workerLog = failed.resolve(worker + ".log");
                            if (Files.exists(workerLog)) {
                                var lines = Files.readAllLines(workerLog);
                                lines.stream().skip(Math.max(0, lines.size() - 30L)).forEach(System.err::println);
                            }
                        }
                        throw error;
                    }
                }
            }
        }
    }

    private void runTrial(int trial, String mode, String broker, MySQLContainer<?> mysql, Admin admin,
                          java.io.BufferedWriter log, java.sql.Connection db) throws Exception {
        String topic = "reminder-lab-" + UUID.randomUUID();
        admin.createTopics(List.of(new NewTopic(topic, PARTITIONS, (short) 1))).all().get(10, TimeUnit.SECONDS);
        var partitions = IntStream.range(0, PARTITIONS).mapToObj(i -> new TopicPartition(topic, i)).toList();
        var offsets = new HashMap<TopicPartition, OffsetSpec>();
        for (var partition : partitions) offsets.put(partition, OffsetSpec.latest());
        var workers = new HashMap<String, Process>();
        Path trialDir = Files.createDirectories(temp.resolve(Integer.toString(trial)));
        var pool = Executors.newSingleThreadExecutor();
        int[] peak = new int[PARTITIONS];
        int[] published = new int[PARTITIONS];
        long kill = -1;
        long reassign = -1;
        long normalSince = -1;
        long recovery = -1;
        int inFlight = 0;
        try {
            for (String worker : WORKERS) workers.put(worker, worker(broker, topic, mysql, trialDir, worker));
            List<MemberDescription> initial = List.of();
            long startup = System.nanoTime();
            while (elapsed(startup) < 25_000) {
                initial = members(admin, topic);
                if (assigned(initial, 3)) break;
                assertThat(workers.values()).allMatch(Process::isAlive);
                Thread.sleep(100);
            }
            assertThat(assigned(initial, 3)).as("three consumers assigned").isTrue();
            String victim = initial.stream().filter(member -> member.assignment().topicPartitions().contains(partitions.get(HOT_PARTITION)))
                    .findFirst().orElseThrow().clientId();
            Path armed = trialDir.resolve(victim).resolve("arm");
            Path committed = trialDir.resolve(victim).resolve("committed");
            long started = System.nanoTime();
            var sender = pool.submit(() -> {
                produce(mode, broker, topic, started, published);
                return elapsed(started);
            });
            boolean drained = false;
            while (elapsed(started) <= 65_000) {
                long at = elapsed(started);
                if (at >= 7000 && !Files.exists(armed)) Files.createFile(armed);
                if (kill < 0 && Files.exists(committed) && !Files.readString(committed).isBlank()) {
                    inFlight = Integer.parseInt(Files.readString(committed));
                    kill = elapsed(started);
                    workers.get(victim).destroyForcibly().onExit().get(5, TimeUnit.SECONDS);
                }
                var committedOffsets = admin.listConsumerGroupOffsets(topic).partitionsToOffsetAndMetadata().get(4, TimeUnit.SECONDS);
                var latest = admin.listOffsets(offsets).all().get(4, TimeUnit.SECONDS);
                int[] lag = new int[PARTITIONS];
                for (int i = 0; i < PARTITIONS; i++) {
                    var partition = partitions.get(i);
                    var committedOffset = committedOffsets.get(partition);
                    lag[i] = Math.toIntExact(latest.get(partition).offset() - (committedOffset == null ? 0 : committedOffset.offset()));
                    peak[i] = Math.max(peak[i], lag[i]);
                }
                var live = members(admin, topic);
                at = elapsed(started);
                if (kill >= 0 && assigned(live, 2)) {
                    if (reassign < 0) reassign = at - kill;
                    if (IntStream.of(lag).max().orElseThrow() <= LAG_BOUND) {
                        if (normalSince < 0) normalSince = at;
                        if (at - normalSince >= 1000 && recovery < 0) recovery = at - kill;
                    } else {
                        normalSince = -1;
                    }
                } else {
                    normalSince = -1;
                }
                emit(log, Map.of("type", "sample", "trial", trial, "mode", mode,
                        "atMs", at, "members", live.size(), "lag", lag));
                if (sender.isDone()) {
                    sender.get();
                    if (recovery >= 0 && IntStream.of(lag).sum() == 0) {
                        drained = true;
                        break;
                    }
                }
                Thread.sleep(250);
            }
            assertThat(drained).as("producer and consumer group drained").isTrue();
            assertThat(kill).isBetween(7000L, 11_000L);
            try (var query = db.createStatement();
                 var counts = query.executeQuery("""
                         SELECT COUNT(*) AS applied, SUM(sequence_no <> seen) AS out_of_order
                         FROM (SELECT sequence_no, ROW_NUMBER() OVER (
                             PARTITION BY reservation_no ORDER BY applied_order
                         ) AS seen FROM lab_projection) AS history
                         """)) {
                counts.next();
                assertThat(counts.getInt("applied")).isEqualTo(EVENTS);
                assertThat(counts.getInt("out_of_order")).isZero();
            }
            long p95;
            int duplicates;
            try (var query = db.createStatement()) {
                try (var sorted = query.executeQuery("SELECT applied_ms - produced_ms FROM lab_projection "
                        + "ORDER BY applied_ms - produced_ms LIMIT 1 OFFSET " + (EVENTS * 95 / 100 - 1))) {
                    sorted.next();
                    p95 = sorted.getLong(1);
                }
                var histogram = new java.util.ArrayList<long[]>();
                try (var distribution = query.executeQuery("SELECT applied_ms - produced_ms AS latency, COUNT(*) "
                        + "FROM lab_projection GROUP BY latency ORDER BY latency")) {
                    while (distribution.next()) histogram.add(new long[]{distribution.getLong(1), distribution.getLong(2)});
                }
                emit(log, Map.of("type", "latency", "trial", trial, "mode", mode, "histogram", histogram));
                try (var stats = query.executeQuery("SELECT total FROM lab_duplicates")) {
                    stats.next();
                    duplicates = stats.getInt(1);
                }
            }
            assertThat(duplicates).as("all records committed before the crash are replayed").isEqualTo(inFlight).isPositive();
            Map<String, Object> summary = Map.ofEntries(Map.entry("type", "summary"), Map.entry("trial", trial),
                    Map.entry("mode", mode), Map.entry("events", EVENTS), Map.entry("rate", RATE),
                    Map.entry("published", published), Map.entry("sendMs", sender.get()), Map.entry("peakLag", peak), Map.entry("p95Ms", p95),
                    Map.entry("killAtMs", kill), Map.entry("reassignMs", reassign), Map.entry("recoveryMs", recovery),
                    Map.entry("duplicatesSuppressed", duplicates), Map.entry("orderViolations", 0),
                    Map.entry("uniqueApplied", EVENTS), Map.entry("baselineHotPartition", HOT_PARTITION));
            emit(log, summary);
            System.out.println(JSON.writeValueAsString(summary));
        } finally {
            for (var worker : workers.values()) {
                if (worker.isAlive()) worker.destroyForcibly();
                worker.waitFor(5, TimeUnit.SECONDS);
            }
            pool.shutdownNow();
        }
    }

    private static void produce(String mode, String broker, String topic, long start, int[] published) {
        try (var producer = new KafkaProducer<String, String>(Map.of("bootstrap.servers", broker, "acks", "all",
                "linger.ms", 0), new StringSerializer(), new StringSerializer())) {
            java.util.concurrent.atomic.AtomicReference<Exception> failure = new java.util.concurrent.atomic.AtomicReference<>();
            for (int i = 0; i < EVENTS; i++) {
                long deadline = start + i * 1_000_000_000L / RATE;
                long wait;
                while ((wait = deadline - System.nanoTime()) > 0) {
                    if (Thread.currentThread().isInterrupted()) return;
                    LockSupport.parkNanos(wait);
                }
                int reservation = i % RESERVATIONS;
                int kindBucket = (reservation * 137) % RESERVATIONS;
                String kind = kindBucket < 192 ? "VISIT" : kindBucket < 228 ? "REVIEW" : "REAPPLY";
                String key = switch (mode) {
                    case "type" -> kind;
                    case "reservation" -> "reminder-" + reservation;
                    default -> throw new IllegalArgumentException(mode);
                };
                String data = i + "," + reservation + "," + (i / RESERVATIONS + 1) + "," + System.currentTimeMillis();
                producer.send(new ProducerRecord<>(topic, key, data), (metadata, error) -> {
                    if (error == null) published[metadata.partition()]++;
                    else failure.compareAndSet(null, error);
                });
            }
            producer.flush();
            if (failure.get() != null) throw new IllegalStateException("Producer failed", failure.get());
        }
    }

    private static List<MemberDescription> members(Admin admin, String topic) throws Exception {
        return List.copyOf(admin.describeConsumerGroups(List.of(topic)).describedGroups().get(topic)
                .get(4, TimeUnit.SECONDS).members());
    }

    private static boolean assigned(List<MemberDescription> members, int expected) {
        return members.size() == expected && members.stream().allMatch(m -> !m.assignment().topicPartitions().isEmpty())
                && members.stream().mapToInt(m -> m.assignment().topicPartitions().size()).sum() == PARTITIONS;
    }

    private static Process worker(String broker, String topic, MySQLContainer<?> mysql, Path directory,
                                  String worker) throws Exception {
        String java = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
        var process = new ProcessBuilder(java, "-cp", classpath, KafkaPartitionWorker.class.getName(), broker, topic,
                worker, directory.resolve(worker).toString()).redirectErrorStream(true)
                .redirectOutput(directory.resolve(worker + ".log").toFile());
        process.environment().put("LAB_DB_URL", mysql.getJdbcUrl());
        process.environment().put("LAB_DB_USER", mysql.getUsername());
        process.environment().put("LAB_DB_PASSWORD", mysql.getPassword());
        return process.start();
    }

    private static long elapsed(long start) {
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
    }

    private static void emit(java.io.BufferedWriter output, Map<String, ?> row) throws Exception {
        output.write(JSON.writeValueAsString(row));
        output.newLine();
        output.flush();
    }
}
