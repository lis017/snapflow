package com.aiworkscheduler.extraction;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.web.server.ResponseStatusException;
import org.testcontainers.containers.MySQLContainer;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

class ExtractionCallQuotaIT {
    @Test
    void concurrentInstancesShareOneAccountQuotaAndRollOverInUtc() throws Exception {
        try (var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            mysql.start();
            try (var firstPool = pool(mysql); var secondPool = pool(mysql)) {
                Flyway.configure().dataSource(firstPool).load().migrate();
                var db = JdbcClient.create(firstPool);
                db.sql("""
                        INSERT INTO app_user (id, email, password_hash) VALUES
                        (41, 'quota-first@example.test', 'fixture'),
                        (42, 'quota-second@example.test', 'fixture')
                        """).update();
                var dayOne = Clock.fixed(Instant.parse("2026-12-23T23:59:59Z"), ZoneOffset.ofHours(9));
                var dayTwo = Clock.offset(dayOne, java.time.Duration.ofSeconds(1));
                try (var first = instance(firstPool, dayOne); var second = instance(secondPool, dayOne);
                     var tomorrow = instance(secondPool, dayTwo); var workers = Executors.newFixedThreadPool(12)) {
                    var firstQuota = first.getBean(ExtractionCallQuota.class);
                    var secondQuota = second.getBean(ExtractionCallQuota.class);
                    var starting = new CyclicBarrier(12);
                    var requests = new ArrayList<Callable<Boolean>>();
                    for (int n = 0; n < 12; n++) {
                        var quota = n % 2 == 0 ? firstQuota : secondQuota;
                        requests.add(() -> {
                            starting.await(10, TimeUnit.SECONDS);
                            return admitted(quota, 41L);
                        });
                    }
                    int allowed = 0;
                    for (var result : workers.invokeAll(requests, 25, TimeUnit.SECONDS)) {
                        if (result.get()) allowed++;
                    }
                    assertEquals(3, allowed);
                    assertEquals(3, calls(db, 41L));
                    assertFalse(secondQuota.hasCapacity(41L));
                    assertTrue(secondQuota.hasCapacity(42L));
                    assertEquals(0, db.sql("SELECT COUNT(*) FROM extraction_call_quota WHERE account_id = 42").query(Integer.class).single());
                    assertTrue(admitted(secondQuota, 42L));
                    assertEquals(1, calls(db, 42L));

                    assertTrue(tomorrow.getBean(ExtractionCallQuota.class).hasCapacity(41L));
                    assertTrue(admitted(tomorrow.getBean(ExtractionCallQuota.class), 41L));
                    assertFalse(firstQuota.hasCapacity(41L));
                    assertFalse(admitted(firstQuota, 41L));
                    assertEquals(1, calls(db, 41L));
                    assertEquals("2026-12-24", db.sql("SELECT usage_day FROM extraction_call_quota WHERE account_id = 41")
                            .query(java.time.LocalDate.class).single().toString());
                    System.out.println("EXTRACTION_QUOTA_CONCURRENCY attempts=12 instances=2 admitted=3 denied=9");
                }
                assertEquals(1, db.sql("DELETE FROM app_user WHERE id = 41").update());
                assertEquals(0, db.sql("SELECT COUNT(*) FROM extraction_call_quota WHERE account_id = 41").query(Integer.class).single());
            }
        }
    }

    private static boolean admitted(ExtractionCallQuota quota, long accountId) {
        try {
            quota.reserve(accountId);
            return true;
        } catch (ResponseStatusException denial) {
            assertEquals(HttpStatus.TOO_MANY_REQUESTS, denial.getStatusCode());
            return false;
        }
    }

    private static int calls(JdbcClient db, long accountId) {
        return db.sql("SELECT calls FROM extraction_call_quota WHERE account_id = :id")
                .param("id", accountId).query(Integer.class).single();
    }

    private static HikariDataSource pool(MySQLContainer<?> mysql) {
        var config = new HikariConfig();
        config.setJdbcUrl(mysql.getJdbcUrl());
        config.setUsername(mysql.getUsername());
        config.setPassword(mysql.getPassword());
        config.setMaximumPoolSize(6);
        return new HikariDataSource(config);
    }

    private static AnnotationConfigApplicationContext instance(HikariDataSource pool, Clock clock) {
        var context = new AnnotationConfigApplicationContext();
        context.register(TransactionConfiguration.class);
        context.registerBean(JdbcTransactionManager.class, () -> new JdbcTransactionManager(pool));
        context.registerBean(ExtractionCallQuota.class, () -> new ExtractionCallQuota(JdbcClient.create(pool), clock, 3));
        context.refresh();
        return context;
    }

    @Configuration(proxyBeanMethods = false)
    @EnableTransactionManagement
    static class TransactionConfiguration {}
}
