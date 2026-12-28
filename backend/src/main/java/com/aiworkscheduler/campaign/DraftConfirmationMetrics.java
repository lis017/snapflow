package com.aiworkscheduler.campaign;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

@Component
class DraftConfirmationMetrics {
    private static final String CONFIRMATIONS = "snapflow.extraction.confirmations";
    private static final String FIELDS = "snapflow.extraction.confirmation.fields";
    private static final Pattern REPORT = Pattern.compile("v1\\.[AKFCR]{5}");
    private static final List<String> FIELD_NAMES = List.of(
            "name", "status", "visit_date", "review_due_date", "reapply_date");
    private static final Map<Character, String> OUTCOMES = Map.of(
            'A', "absent", 'K', "kept", 'F', "filled", 'C', "corrected", 'R', "cleared");

    private final List<Map<Character, Counter>> fields;
    private final Counter changed;
    private final Counter unchanged;

    DraftConfirmationMetrics(MeterRegistry meters) {
        changed = meters.counter(CONFIRMATIONS, "result", "changed");
        unchanged = meters.counter(CONFIRMATIONS, "result", "unchanged");
        // Register zeroes so a scrape before the first pilot use can establish a baseline.
        fields = FIELD_NAMES.stream().map(field -> {
            Map<Character, Counter> counters = new HashMap<>();
            OUTCOMES.forEach((code, outcome) ->
                    counters.put(code, meters.counter(FIELDS, "field", field, "result", outcome)));
            return Map.copyOf(counters);
        }).toList();
    }

    void recordOnCommit(List<String> reports) {
        if (reports == null || reports.size() != 1) return;
        String report = reports.getFirst();
        if (!REPORT.matcher(report).matches()) return;
        String dispositions = report.substring(3);

        // afterCompletion isolates telemetry failures from an already committed registration.
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCompletion(int status) {
                if (status == STATUS_COMMITTED) record(dispositions);
            }
        });
    }

    private void record(String dispositions) {
        boolean edited = false;
        for (int index = 0; index < fields.size(); index++) {
            char disposition = dispositions.charAt(index);
            fields.get(index).get(disposition).increment();
            edited |= disposition != 'A' && disposition != 'K';
        }
        (edited ? changed : unchanged).increment();
    }
}
