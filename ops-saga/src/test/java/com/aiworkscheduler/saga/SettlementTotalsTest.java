package com.aiworkscheduler.saga;

import org.junit.jupiter.api.Test;

import java.util.Map;
import java.util.TreeMap;

import static com.aiworkscheduler.saga.SettlementCases.Expected.BALANCED;
import static com.aiworkscheduler.saga.SettlementCases.Expected.DISCREPANCY;
import static org.assertj.core.api.Assertions.assertThat;

class SettlementTotalsTest {
    @Test
    void reproduceFailureOfDailyTotalsComparison() {
        int correct = 0;
        for (var scenario : SettlementCases.all()) {
            var outcome = totals(scenario.orders()).equals(totals(scenario.provider())) ? BALANCED : DISCREPANCY;
            if (outcome == scenario.expected()) correct++;
            System.out.printf("SETTLEMENT_RESULT {\"mode\":\"totals\",\"case\":\"%s\",\"expected\":\"%s\",\"actual\":\"%s\"}%n",
                    scenario.name(), scenario.expected(), outcome);
        }
        assertThat(correct).isEqualTo(5);
    }

    private static Map<String, Long> totals(SettlementBatch batch) {
        Map<String, Long> totals = new TreeMap<>();
        for (var line : batch.lines()) {
            if (line.occurredAt().isBefore(SettlementCases.START) || !line.occurredAt().isBefore(SettlementCases.END)) continue;
            long signed = line.effect() == PaymentGateway.Effect.CAPTURE ? line.minorUnits() : -line.minorUnits();
            totals.merge(line.currency(), signed, Math::addExact);
        }
        return totals;
    }
}
