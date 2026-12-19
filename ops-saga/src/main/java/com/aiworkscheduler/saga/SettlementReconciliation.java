package com.aiworkscheduler.saga;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;

import static com.aiworkscheduler.saga.SettlementBatch.Line;

public final class SettlementReconciliation {
    public enum Status { BALANCED, DISCREPANCY, INCOMPLETE }
    public enum Issue { REFERENCE_CONFLICT, MULTIPLE_LINES, MISSING_PROVIDER, UNEXPECTED_PROVIDER, AMOUNT_MISMATCH }
    public record Key(UUID order, PaymentGateway.Effect effect, String currency) {}
    public record Finding(Key key, Issue issue, Long expectedMinorUnits, Long providerMinorUnits) {}
    public record Report(Status status, boolean ordersSealed, boolean providerSealed, long matched,
                         long exactReplays, List<Finding> findings) {
        public Report {
            findings = List.copyOf(findings);
        }
    }

    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final Comparator<Key> ORDER = Comparator.comparing(Key::order)
            .thenComparing(Key::effect).thenComparing(Key::currency);

    private SettlementReconciliation() {}

    public static Report compare(LocalDate day, SettlementBatch orders, SettlementBatch provider) {
        Instant from = day.atStartOfDay(SEOUL).toInstant();
        Instant until = day.plusDays(1).atStartOfDay(SEOUL).toInstant();
        boolean ordersSealed = !orders.completeBefore().isBefore(until);
        boolean providerSealed = !provider.completeBefore().isBefore(until);
        if (!ordersSealed || !providerSealed) return new Report(Status.INCOMPLETE, ordersSealed, providerSealed, 0, 0, List.of());

        var left = index(orders, from, until);
        var right = index(provider, from, until);
        Set<Key> keys = new TreeSet<>(ORDER);
        keys.addAll(left.byKey().keySet());
        keys.addAll(right.byKey().keySet());
        keys.addAll(left.conflicts());
        keys.addAll(right.conflicts());

        List<Finding> findings = new ArrayList<>();
        long matched = 0;
        for (var key : keys) {
            var finding = compare(key, left, right);
            if (finding == null) matched++;
            else findings.add(finding);
        }
        return new Report(findings.isEmpty() ? Status.BALANCED : Status.DISCREPANCY, true, true,
                matched, left.exactReplays() + right.exactReplays(), findings);
    }

    private static Finding compare(Key key, Indexed left, Indexed right) {
        if (left.conflicts().contains(key) || right.conflicts().contains(key)) {
            return new Finding(key, Issue.REFERENCE_CONFLICT, null, null);
        }
        var expected = left.byKey().getOrDefault(key, List.of());
        var actual = right.byKey().getOrDefault(key, List.of());
        if (expected.size() > 1 || actual.size() > 1) return new Finding(key, Issue.MULTIPLE_LINES, null, null);
        if (actual.isEmpty()) return new Finding(key, Issue.MISSING_PROVIDER, expected.getFirst().minorUnits(), null);
        if (expected.isEmpty()) return new Finding(key, Issue.UNEXPECTED_PROVIDER, null, actual.getFirst().minorUnits());
        long expectedAmount = expected.getFirst().minorUnits();
        long actualAmount = actual.getFirst().minorUnits();
        return expectedAmount == actualAmount ? null : new Finding(key, Issue.AMOUNT_MISMATCH, expectedAmount, actualAmount);
    }

    private static Indexed index(SettlementBatch batch, Instant from, Instant until) {
        Map<String, List<Line>> groups = new HashMap<>();
        for (var line : batch.lines()) {
            if (!line.occurredAt().isBefore(from) && line.occurredAt().isBefore(until)) {
                groups.computeIfAbsent(line.reference(), ref -> new ArrayList<>()).add(line);
            }
        }
        Map<Key, List<Line>> byKey = new HashMap<>();
        Set<Key> conflicts = new HashSet<>();
        long replays = 0;
        for (var group : groups.values()) {
            var distinct = new HashSet<>(group);
            replays += group.size() - distinct.size();
            if (distinct.size() > 1) {
                for (var line : distinct) conflicts.add(key(line));
            } else {
                var line = group.getFirst();
                byKey.computeIfAbsent(key(line), ignored -> new ArrayList<>()).add(line);
            }
        }
        return new Indexed(byKey, conflicts, replays);
    }

    private static Key key(Line line) {
        return new Key(line.order(), line.effect(), line.currency());
    }

    private record Indexed(Map<Key, List<Line>> byKey, Set<Key> conflicts, long exactReplays) {}
}
