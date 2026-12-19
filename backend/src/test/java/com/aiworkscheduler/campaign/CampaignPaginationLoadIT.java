package com.aiworkscheduler.campaign;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.testcontainers.containers.MySQLContainer;

import java.time.Clock;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;

class CampaignPaginationLoadIT {
    private static final int PAGE_SIZE = 50;
    private static final String OFFSET = """
            SELECT item.id, item.name, item.status, item.visit_date, item.review_due_date, item.reapply_date
            FROM (SELECT id FROM campaign FORCE INDEX (campaign_owner_idx)
                  WHERE owner_id = 1 ORDER BY id DESC LIMIT 50 OFFSET %d) AS page
            JOIN campaign AS item ON item.id = page.id ORDER BY item.id DESC
            """;
    private static final int[] OFFSETS = {0, 450_000, 810_000};

    @Test
    void fixedPositionsOnOneMillionRows() throws Exception {
        boolean guarded = Boolean.getBoolean("campaign.page.guarded");
        try (var mysql = new MySQLContainer<>("mysql:8.4.13").withCreateContainerCmdModifier(command ->
                command.getHostConfig().withNanoCPUs(2_000_000_000L).withMemory(1024L * 1024 * 1024))) {
            mysql.start();
            var config = new HikariConfig();
            config.setJdbcUrl(mysql.getJdbcUrl());
            config.setUsername(mysql.getUsername());
            config.setPassword(mysql.getPassword());
            config.setMaximumPoolSize(4);
            try (var pool = new HikariDataSource(config); var workers = Executors.newFixedThreadPool(4)) {
                Flyway.configure().dataSource(pool).load().migrate();
                var db = JdbcClient.create(pool);
                seed(db);
                var store = new CampaignStore(db, Clock.systemUTC());
                var lookup = guarded ? CampaignStore.class.getDeclaredMethod("pageRows", long.class, Long.class, int.class) : null;
                System.out.println("PAGE_PLAN offset " + db.sql("EXPLAIN ANALYZE " + OFFSET.formatted(810_000))
                        .query(String.class).single().replace("\n", " ").trim());
                if (guarded) {
                    System.out.println("PAGE_PLAN keyset " + db.sql("""
                            EXPLAIN ANALYZE SELECT id,name,status,visit_date,review_due_date,reapply_date FROM campaign
                            WHERE owner_id = 1 AND id < %d ORDER BY id DESC LIMIT 50
                            """.formatted(idAt(809_999))).query(String.class).single().replace("\n", " ").trim());
                }
                for (int round = 1; round <= 3; round++) {
                    for (int offset : OFFSETS) {
                        List<Callable<Long>> tasks = new ArrayList<>();
                        for (int sample = 0; sample < 12; sample++) tasks.add(() -> {
                            long start = System.nanoTime();
                            List<Campaign> items;
                            if (guarded) {
                                Long before = offset == 0 ? null : idAt(offset - 1);
                                items = ((List<?>) lookup.invoke(store, 1L, before, PAGE_SIZE)).stream()
                                        .map(Campaign.class::cast).toList();
                            } else {
                                items = db.sql(OFFSET.formatted(offset)).query((row, i) -> new Campaign(row.getLong("id"),
                                        row.getString("name"), Campaign.Status.valueOf(row.getString("status")),
                                        row.getObject("visit_date", LocalDate.class), row.getObject("review_due_date", LocalDate.class),
                                        row.getObject("reapply_date", LocalDate.class))).list();
                            }
                            long nanos = System.nanoTime() - start;
                            assertThat(items.stream().map(Campaign::id)).containsExactlyElementsOf(java.util.stream.IntStream.range(offset, offset + PAGE_SIZE)
                                    .mapToLong(CampaignPaginationLoadIT::idAt).boxed().toList());
                            return nanos;
                        });
                        var times = workers.invokeAll(tasks);
                        long[] elapsed = new long[times.size()];
                        for (int i = 0; i < times.size(); i++) elapsed[i] = times.get(i).get();
                        Arrays.sort(elapsed);
                        long p95 = elapsed[(int) Math.ceil(elapsed.length * .95) - 1];
                        System.out.printf(java.util.Locale.ROOT,
                                "PAGE_EVIDENCE {\"mode\":\"%s\",\"round\":%d,\"offset\":%d,\"valid\":%d,\"p95Ms\":%.3f}%n",
                                guarded ? "keyset" : "offset", round, offset, elapsed.length, p95 / 1_000_000.0);
                    }
                }
            }
        }
    }

    private static long idAt(int offset) {
        return 999_999L - 10L * (offset / 9) - offset % 9;
    }

    private static void seed(JdbcClient db) {
        db.sql("INSERT INTO app_user(id,email,password_hash) VALUES (1,'fixture-one@example.invalid','synthetic'),(2,'fixture-two@example.invalid','synthetic')").update();
        db.sql("""
                CREATE TABLE lab_digit (n INT PRIMARY KEY)
                """).update();
        db.sql("INSERT INTO lab_digit VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)").update();
        for (int chunk = 0; chunk < 10; chunk++) {
            db.sql("""
                    INSERT INTO campaign(id, owner_id,name,status,visit_date)
                    SELECT id, IF(MOD(id,10)=0,2,1), CONCAT('fixture-',id), 'APPLIED', '2027-01-15'
                    FROM (
                        SELECT :base + 1 + a.n + 10*b.n + 100*c.n + 1000*d.n + 10000*e.n AS id
                        FROM lab_digit a CROSS JOIN lab_digit b CROSS JOIN lab_digit c
                        CROSS JOIN lab_digit d CROSS JOIN lab_digit e
                    ) AS fixture ORDER BY id
                    """).param("base", chunk * 100_000).update();
        }
        assertThat(db.sql("SELECT COUNT(*) FROM campaign").query(Integer.class).single()).isEqualTo(1_000_000);
        assertThat(db.sql("SELECT COUNT(*) FROM campaign WHERE owner_id=1").query(Integer.class).single()).isEqualTo(900_000);
        db.sql("ANALYZE TABLE campaign").query((row, i) -> row.getString("Msg_text")).list();
    }
}
