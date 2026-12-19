package com.aiworkscheduler.saga;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import static com.aiworkscheduler.saga.PaymentGateway.Effect.CAPTURE;
import static com.aiworkscheduler.saga.PaymentGateway.Effect.REFUND;
import static com.aiworkscheduler.saga.SettlementBatch.Line;

final class SettlementCases {
    static final LocalDate DAY = LocalDate.of(2027, 1, 15);
    static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    static final Instant START = DAY.atStartOfDay(SEOUL).toInstant();
    static final Instant END = DAY.plusDays(1).atStartOfDay(SEOUL).toInstant();

    enum Expected { BALANCED, DISCREPANCY, INCOMPLETE }
    record Case(String name, SettlementBatch orders, SettlementBatch provider, Expected expected, Set<String> issueCodes) {}

    static List<Case> all() {
        var first = line(1, CAPTURE, "KRW", 200, "a");
        var second = line(2, CAPTURE, "KRW", 400, "b");
        var refund = line(3, REFUND, "KRW", 100, "c");
        return List.of(
                scenario("valid_capture_and_refund", List.of(first, refund), List.of(first, refund), Expected.BALANCED),
                scenario("offsetting_amount_differences", List.of(first, second),
                        List.of(line(1, CAPTURE, "KRW", 300, "a"), line(2, CAPTURE, "KRW", 300, "b")),
                        Expected.DISCREPANCY, "AMOUNT_MISMATCH"),
                scenario("missing_and_extra_equal_amount", List.of(first),
                        List.of(line(9, CAPTURE, "KRW", 200, "z")), Expected.DISCREPANCY, "MISSING_PROVIDER", "UNEXPECTED_PROVIDER"),
                scenario("currency_mismatch", List.of(first), List.of(line(1, CAPTURE, "USD", 200, "a")),
                        Expected.DISCREPANCY, "MISSING_PROVIDER", "UNEXPECTED_PROVIDER"),
                scenario("exact_provider_replay", List.of(first), List.of(first, first), Expected.BALANCED),
                scenario("conflicting_reference", List.of(first, second),
                        List.of(first, line(2, CAPTURE, "KRW", 400, "a")), Expected.DISCREPANCY, "REFERENCE_CONFLICT"),
                scenario("multiple_provider_references_one_effect", List.of(first),
                        List.of(line(1, CAPTURE, "KRW", 100, "d"), line(1, CAPTURE, "KRW", 100, "e")),
                        Expected.DISCREPANCY, "MULTIPLE_LINES"),
                new Case("incomplete_missing_line", batch(List.of(first)), new SettlementBatch(END.minusSeconds(1), List.of()),
                        Expected.INCOMPLETE, Set.of()),
                new Case("incomplete_even_when_current_totals_match", batch(List.of(first)),
                        new SettlementBatch(END.minusSeconds(1), List.of(first)), Expected.INCOMPLETE, Set.of()),
                scenario("sealed_empty_day", List.of(), List.of(), Expected.BALANCED),
                scenario("wrong_effect", List.of(refund), List.of(line(3, CAPTURE, "KRW", 100, "c")),
                        Expected.DISCREPANCY, "MISSING_PROVIDER", "UNEXPECTED_PROVIDER"),
                scenario("half_open_seoul_day", List.of(first, at(second, END)),
                        List.of(first, at(refund, START.minusNanos(1))), Expected.BALANCED));
    }

    static SettlementBatch batch(List<Line> lines) {
        return new SettlementBatch(END, lines);
    }

    private static Case scenario(String name, List<Line> orders, List<Line> provider, Expected expected, String... codes) {
        return new Case(name, batch(orders), batch(provider), expected, Set.of(codes));
    }

    private static Line line(long order, PaymentGateway.Effect effect, String currency, long amount, String reference) {
        return new Line(new UUID(0, order), effect, currency, amount, reference, START);
    }

    private static Line at(Line line, Instant instant) {
        return new Line(line.order(), line.effect(), line.currency(), line.minorUnits(), line.reference(), instant);
    }
}
