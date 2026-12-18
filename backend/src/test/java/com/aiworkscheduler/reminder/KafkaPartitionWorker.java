package com.aiworkscheduler.reminder;

import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.RangeAssignor;
import org.apache.kafka.common.serialization.StringDeserializer;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.time.Duration;
import java.util.Map;

/** A disposable consumer process so the experiment can interrupt it without a graceful leave or final commit. */
public final class KafkaPartitionWorker {
    public static void main(String[] args) throws Exception {
        String broker = args[0];
        String topic = args[1];
        String id = args[2];
        Path control = Path.of(args[3]);
        Files.createDirectories(control);
        var properties = Map.<String, Object>of(
                "bootstrap.servers", broker, "group.id", topic, "client.id", id,
                "group.instance.id", id, "auto.offset.reset", "earliest", "enable.auto.commit", false,
                "partition.assignment.strategy", RangeAssignor.class.getName(), "session.timeout.ms", 6000,
                "heartbeat.interval.ms", 500, "max.poll.records", 16);
        try (var consumer = new KafkaConsumer<String, String>(properties, new StringDeserializer(), new StringDeserializer());
             var db = DriverManager.getConnection(System.getenv("LAB_DB_URL"), System.getenv("LAB_DB_USER"),
                     System.getenv("LAB_DB_PASSWORD"));
             var insert = db.prepareStatement("""
                     INSERT IGNORE INTO lab_projection
                         (id, reservation_no, sequence_no, produced_ms, applied_ms)
                     VALUES (?, ?, ?, ?, ?)
                     """);
             var retry = db.prepareStatement("UPDATE lab_duplicates SET total = total + ? WHERE singleton = 1")) {
            db.setAutoCommit(false);
            consumer.subscribe(java.util.List.of(topic));
            while (true) {
                var batch = consumer.poll(Duration.ofMillis(120));
                if (batch.isEmpty()) continue;
                int duplicates = 0;
                for (var record : batch) {
                    // Controlled processing cost per message, identical for both partition keys.
                    Thread.sleep(8);
                    String[] fields = record.value().split(",", -1);
                    insert.setInt(1, Integer.parseInt(fields[0]));
                    insert.setInt(2, Integer.parseInt(fields[1]));
                    insert.setInt(3, Integer.parseInt(fields[2]));
                    insert.setLong(4, Long.parseLong(fields[3]));
                    insert.setLong(5, System.currentTimeMillis());
                    if (insert.executeUpdate() == 0) duplicates++;
                }
                if (duplicates > 0) {
                    retry.setInt(1, duplicates);
                    retry.executeUpdate();
                }
                db.commit();
                if (Files.exists(control.resolve("arm"))) {
                    Files.writeString(control.resolve("committed"), Integer.toString(batch.count()));
                    // The controller terminates this JVM before an offset commit.
                    Thread.sleep(Duration.ofMinutes(8));
                }
                consumer.commitSync();
            }
        }
    }

    private KafkaPartitionWorker() {}
}
