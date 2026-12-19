package com.aiworkscheduler.saga;

import java.io.IOException;
import java.io.PrintStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class SettlementReport {
    private SettlementReport() {}

    public static void main(String[] args) throws IOException {
        int code = run(args, System.out);
        if (code != 0) System.exit(code);
    }

    static int run(String[] args, PrintStream out) throws IOException {
        if (args.length != 3) throw new IllegalArgumentException("Usage: SettlementReport YYYY-MM-DD orders.tsv provider.tsv");
        var day = LocalDate.parse(args[0]);
        var report = SettlementReconciliation.compare(day, read(Path.of(args[1])), read(Path.of(args[2])));
        out.printf("%s\t%s\tordersSealed=%b\tproviderSealed=%b\tmatched=%d\texactReplays=%d%n", day, report.status(),
                report.ordersSealed(), report.providerSealed(), report.matched(), report.exactReplays());
        for (var finding : report.findings()) {
            out.printf("%s\t%s\t%s\t%s\t%s\t%s%n", finding.issue(), finding.key().order(), finding.key().effect(),
                    finding.key().currency(), finding.expectedMinorUnits(), finding.providerMinorUnits());
        }
        return switch (report.status()) {
            case BALANCED -> 0;
            case DISCREPANCY -> 2;
            case INCOMPLETE -> 3;
        };
    }

    private static SettlementBatch read(Path file) throws IOException {
        try (var reader = Files.newBufferedReader(file)) {
            String first = reader.readLine();
            String prefix = "complete_before\t";
            if (first == null || !first.startsWith(prefix)) throw new IllegalArgumentException("Missing completion watermark");
            var cutoff = Instant.parse(first.substring(prefix.length()));
            List<SettlementBatch.Line> lines = new ArrayList<>();
            for (String row; (row = reader.readLine()) != null;) {
                var fields = row.split("\t", -1);
                if (fields.length != 6) throw new IllegalArgumentException("Expected six settlement columns");
                lines.add(new SettlementBatch.Line(UUID.fromString(fields[0]), PaymentGateway.Effect.valueOf(fields[1]), fields[2],
                        Long.parseLong(fields[3]), fields[4], Instant.parse(fields[5])));
            }
            return new SettlementBatch(cutoff, lines);
        }
    }
}
