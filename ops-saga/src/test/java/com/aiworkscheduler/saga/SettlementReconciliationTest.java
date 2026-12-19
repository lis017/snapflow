package com.aiworkscheduler.saga;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class SettlementReconciliationTest {
    @TempDir Path temporary;

    @Test
    void compareEachFrozenFixtureAndItsReverse() {
        for (var scenario : SettlementCases.all()) {
            var report = SettlementReconciliation.compare(SettlementCases.DAY, scenario.orders(), scenario.provider());
            var reversed = SettlementReconciliation.compare(SettlementCases.DAY,
                    reverse(scenario.orders()), reverse(scenario.provider()));
            assertThat(report).as(scenario.name()).isEqualTo(reversed);
            assertThat(report.status().name()).as(scenario.name()).isEqualTo(scenario.expected().name());
            var codes = report.findings().stream().map(f -> f.issue().name()).collect(Collectors.toSet());
            assertThat(codes).as(scenario.name()).isEqualTo(scenario.issueCodes());
            if (scenario.name().equals("exact_provider_replay")) assertThat(report.exactReplays()).isEqualTo(1);
            if (scenario.expected() == SettlementCases.Expected.INCOMPLETE) {
                assertThat(report.providerSealed()).isFalse();
                assertThat(report.matched()).isZero();
            }
            System.out.printf("SETTLEMENT_RESULT {\"mode\":\"per_effect\",\"case\":\"%s\",\"expected\":\"%s\","
                            + "\"actual\":\"%s\",\"findingCount\":%d,\"exactReplays\":%d,\"stableWhenReversed\":true}%n",
                    scenario.name(), scenario.expected(), report.status(), report.findings().size(), report.exactReplays());
        }
    }

    @Test
    void cliNeverReportsOpenOrMalformedInputAsBalanced() throws Exception {
        var orders = temporary.resolve("orders.tsv");
        var provider = temporary.resolve("provider.tsv");
        var header = "complete_before\t" + SettlementCases.END + "\n";
        var line = "00000000-0000-0000-0000-000000000001\tCAPTURE\tKRW\t200\ta\t" + SettlementCases.START + "\n";
        Files.writeString(orders, header + line);
        var out = new ByteArrayOutputStream();
        try (var printer = new PrintStream(out)) {
            String[] arguments = {SettlementCases.DAY.toString(), orders.toString(), provider.toString()};
            Files.writeString(provider, "complete_before\t" + SettlementCases.START + "\n");
            assertThat(SettlementReport.run(arguments, printer)).isEqualTo(3);
            assertThat(out.toString()).contains("INCOMPLETE").doesNotContain("MISSING_PROVIDER");
            Files.writeString(provider, header);
            assertThat(SettlementReport.run(arguments, printer)).isEqualTo(2);
            assertThat(out.toString()).contains("MISSING_PROVIDER");
            Files.writeString(provider, header + line);
            assertThat(SettlementReport.run(arguments, printer)).isZero();
            Files.writeString(provider, header + "unexpected\n");
            assertThatThrownBy(() -> SettlementReport.run(arguments, printer)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    private static SettlementBatch reverse(SettlementBatch batch) {
        return new SettlementBatch(batch.completeBefore(), batch.lines().reversed());
    }
}
