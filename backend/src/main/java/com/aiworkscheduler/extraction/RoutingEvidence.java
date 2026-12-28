package com.aiworkscheduler.extraction;

import java.time.LocalDate;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;

/** Recognizes the subset of text announcements whose extracted fields can all be checked. */
record RoutingEvidence(String name, String status, String statusQuote, Map<String, String> dates) {
    private static final Pattern HEADER = Pattern.compile(
            "\\[([^\\[\\]]{1,80})]\\s*(.+)");
    private static final Pattern DATE_LINE = Pattern.compile(
            "(방문일|리뷰 마감일|재지원 가능일)\\s*:\\s*([0-9]{4}-[0-9]{2}-[0-9]{2})");
    private static final Pattern PLAIN_NAME = Pattern.compile("[\\p{L}][\\p{L} ]*");

    static RoutingEvidence fromText(String source) {
        if (source == null || source.length() > 500 || source.isBlank()) return null;
        var lines = source.lines().map(String::strip).filter(line -> !line.isEmpty()).toList();
        if (lines.size() < 2 || lines.size() > 4) return null;

        var header = HEADER.matcher(lines.getFirst());
        if (!header.matches() || header.group(1).isBlank()) return null;
        String statusQuote = header.group(2);
        StatusEvidence status = StatusEvidence.statusIn(statusQuote);
        if (status == null) return null;
        var dates = new HashMap<String, String>();
        for (String line : lines.subList(1, lines.size())) {
            var row = DATE_LINE.matcher(line);
            if (!row.matches()) return null;
            String date = row.group(2);
            if (DraftDates.accept(date, date, null) == null || dates.put(row.group(1), date) != null) return null;
        }

        return new RoutingEvidence(header.group(1).strip(), status.name(), statusQuote, Map.copyOf(dates));
    }

    Draft localDraft(String source, LocalDate reference) {
        if (!PLAIN_NAME.matcher(name).matches()) return null;
        var draft = new Draft(new Draft.Field(name, name), new Draft.Field(status, statusQuote),
                dateField("방문일"), dateField("리뷰 마감일"), dateField("재지원 가능일")).validated(source, reference);
        return matches(draft) ? draft : null;
    }

    private Draft.Field dateField(String label) {
        String date = dates.get(label);
        return new Draft.Field(date, date);
    }

    boolean matches(Draft draft) {
        return name.equals(draft.name().value()) && status.equals(draft.status().value())
                && Objects.equals(dates.get("방문일"), draft.visitDate().value())
                && Objects.equals(dates.get("리뷰 마감일"), draft.reviewDueDate().value())
                && Objects.equals(dates.get("재지원 가능일"), draft.reapplyDate().value());
    }
}
