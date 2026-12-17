package com.aiworkscheduler.migration;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

public final class GuardedIndexes {
    private static final int ATTEMPTS = 3;
    private static final long PREFLIGHT_MS = 1_000;
    private static final int LOCK_WAIT_SECONDS = 1;
    private static final int DDL_TIMEOUT_SECONDS = 90;

    private GuardedIndexes() {}

    public static void run(String json) throws Exception {
        var plan = new ObjectMapper().readValue(json, Plan.class);
        validate(plan);
        try (var db = DriverManager.getConnection(required("DB_URL"), required("DB_USERNAME"), required("DB_PASSWORD"))) {
            preconditions(db, plan);
            apply(db, plan);
        }
    }

    private static void preconditions(Connection db, Plan plan) throws SQLException {
        try (var statement = db.createStatement()) {
            statement.execute("SET SESSION lock_wait_timeout=" + LOCK_WAIT_SECONDS);
            try (var rows = statement.executeQuery("SELECT GET_LOCK(SHA2(CONCAT('snapflow-index:', DATABASE()),256),0)")) {
                if (!rows.next() || rows.getInt(1) != 1) throw new IllegalStateException("Another schema job is active");
            }
            try (var rows = statement.executeQuery("""
                    SELECT ENABLED FROM performance_schema.setup_instruments
                    WHERE NAME = 'wait/lock/metadata/sql/mdl'
                    """)) {
                if (!rows.next() || !"YES".equals(rows.getString(1))) {
                    throw new IllegalStateException("MySQL metadata lock instrumentation must be enabled");
                }
            }
        }
        try (var statement = db.prepareStatement("""
                SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
                """)) {
            statement.setString(1, plan.table());
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !"InnoDB".equalsIgnoreCase(rows.getString(1))) {
                    throw new IllegalStateException("Index changes require an existing InnoDB table");
                }
            }
        }
    }

    private static void apply(Connection db, Plan plan) throws SQLException, InterruptedException {
        if (applied(db, plan) == plan.indexes().size()) {
            event("already_applied", 0, 0);
            return;
        }
        var additions = plan.indexes().stream()
                .map(index -> "ADD INDEX " + quoted(index.name()) + " (" + index.columns().stream()
                        .map(GuardedIndexes::quoted).collect(Collectors.joining(", ")) + ")")
                .collect(Collectors.joining(", "));
        var ddl = "ALTER TABLE " + quoted(plan.table()) + " " + additions + ", ALGORITHM=INPLACE, LOCK=NONE";
        for (int attempt = 1; attempt <= ATTEMPTS; attempt++) {
            long started = System.nanoTime();
            if (!clearToSubmit(db, plan.table())) {
                requireAbsent(db, plan);
                event("preflight_timeout", attempt, started);
            } else {
                try (var statement = db.createStatement()) {
                    statement.setQueryTimeout(DDL_TIMEOUT_SECONDS);
                    statement.execute(ddl);
                    if (applied(db, plan) != plan.indexes().size()) {
                        throw new IllegalStateException("DDL returned without all requested indexes");
                    }
                    event("applied", attempt, started);
                    return;
                } catch (SQLException error) {
                    requireAbsent(db, plan);
                    if (error.getErrorCode() != 1205) throw error;
                    event("ddl_lock_timeout", attempt, started);
                }
            }
            if (attempt < ATTEMPTS) Thread.sleep(attempt * 500L);
        }
        throw new IllegalStateException("Index migration stopped after " + ATTEMPTS + " attempts; no requested index was created");
    }

    private static boolean clearToSubmit(Connection db, String table) throws SQLException, InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(PREFLIGHT_MS);
        try (var statement = db.prepareStatement("""
                SELECT EXISTS (
                    SELECT 1 FROM performance_schema.metadata_locks l
                    JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID
                    WHERE l.OBJECT_SCHEMA=DATABASE() AND l.OBJECT_NAME=? AND l.OBJECT_TYPE='TABLE'
                      AND (l.LOCK_STATUS='PENDING' OR l.LOCK_TYPE='EXCLUSIVE'
                        OR (l.LOCK_DURATION IN ('TRANSACTION','EXPLICIT') AND t.PROCESSLIST_COMMAND='Sleep'))
                )
                """)) {
            statement.setString(1, table);
            do {
                try (var rows = statement.executeQuery()) {
                    if (rows.next() && !rows.getBoolean(1)) return true;
                }
                long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
                if (remaining <= 0) return false;
                Thread.sleep(Math.min(100, remaining));
            } while (System.nanoTime() < deadline);
        }
        return false;
    }

    private static int applied(Connection db, Plan plan) throws SQLException {
        Map<String, List<String>> found = new LinkedHashMap<>();
        try (var statement = db.prepareStatement("""
                SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE, SUB_PART, COLLATION, IS_VISIBLE
                FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME, SEQ_IN_INDEX
                """)) {
            statement.setString(1, plan.table());
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String name = rows.getString(1);
                    if (plan.indexes().stream().noneMatch(index -> index.name().equalsIgnoreCase(name))) continue;
                    String column = rows.getString(2);
                    if (rows.getInt(3) != 1 || !"BTREE".equals(rows.getString(4))
                            || rows.getObject(5) != null || !"A".equals(rows.getString(6))
                            || !"YES".equals(rows.getString(7)) || column == null) {
                        throw new IllegalStateException("Index definition mismatch: " + name);
                    }
                    found.computeIfAbsent(name.toLowerCase(java.util.Locale.ROOT), ignored -> new ArrayList<>()).add(column);
                }
            }
        }
        for (var index : plan.indexes()) {
            var columns = found.get(index.name());
            if (columns != null && !columns.equals(index.columns())) {
                throw new IllegalStateException("Index column order mismatch: " + index.name());
            }
        }
        if (!found.isEmpty() && found.size() != plan.indexes().size()) {
            throw new IllegalStateException("Partial index set detected; rollout blocked");
        }
        return found.size();
    }

    private static void requireAbsent(Connection db, Plan plan) throws SQLException {
        if (applied(db, plan) != 0) throw new IllegalStateException("Index state changed unexpectedly after failure");
    }

    private static void validate(Plan plan) {
        quoted(plan.table());
        if (plan.indexes() == null || plan.indexes().isEmpty()) throw new IllegalArgumentException("No indexes in plan");
        var names = new HashSet<String>();
        for (var index : plan.indexes()) {
            quoted(index.name());
            if (!names.add(index.name()) || index.columns() == null || index.columns().isEmpty()) {
                throw new IllegalArgumentException("Duplicate index or missing index columns");
            }
            for (String column : index.columns()) quoted(column);
        }
    }

    private static String quoted(String value) {
        if (value == null || !value.matches("[a-z_][a-z0-9_]{0,63}")) throw new IllegalArgumentException("Invalid SQL identifier");
        return "`" + value + "`";
    }

    private static String required(String name) {
        var value = System.getenv(name);
        if (value == null || value.isBlank()) throw new IllegalArgumentException("Missing environment variable: " + name);
        return value;
    }

    private static void event(String event, int attempt, long started) {
        long elapsed = started == 0 ? 0 : TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
        System.out.printf("{\"event\":\"%s\",\"attempt\":%d,\"elapsedMs\":%d}%n", event, attempt, elapsed);
    }

    record Plan(String table, List<Index> indexes) {}
    record Index(String name, List<String> columns) {}
}
