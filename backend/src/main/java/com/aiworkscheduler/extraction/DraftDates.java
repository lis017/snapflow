package com.aiworkscheduler.extraction;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.time.MonthDay;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.regex.Pattern;

final class DraftDates {
    private static final Pattern ISO = Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}");
    private static final Pattern KOREAN = Pattern.compile("([0-9]{4})년\\s*([0-9]{1,2})월\\s*([0-9]{1,2})일");

    private static final Pattern KOREAN_MONTH_DAY = Pattern.compile("([0-9]{1,2})월\\s*([0-9]{1,2})일");
    private static final Pattern NUMERIC_MONTH_DAY = Pattern.compile("([0-9]{1,2})[/-]([0-9]{1,2})");
    private static final int MAX_ANCHOR_DISTANCE_DAYS = 90;

    private DraftDates() {}

    static LocalDate explicitDate(String evidence) {
        if (evidence == null) return null;
        try {
            return supportedDate(evidence, null);
        } catch (DateTimeException exception) {
            return null;
        }
    }

    static LocalDate anchoredMonthDay(String evidence, List<LocalDate> anchors) {
        if (evidence == null || anchors.isEmpty()) return null;
        int year = anchors.getFirst().getYear();
        if (anchors.stream().anyMatch(anchor -> anchor.getYear() != year)) return null;

        var parts = KOREAN_MONTH_DAY.matcher(evidence);
        if (!parts.matches()) {
            parts = NUMERIC_MONTH_DAY.matcher(evidence);
            if (!parts.matches()) return null;
        }
        try {
            var monthDay = MonthDay.of(Integer.parseInt(parts.group(1)), Integer.parseInt(parts.group(2)));
            if (!monthDay.isValidYear(year)) return null;
            LocalDate date = monthDay.atYear(year);
            return anchors.stream().anyMatch(anchor ->
                    Math.abs(ChronoUnit.DAYS.between(anchor, date)) <= MAX_ANCHOR_DISTANCE_DAYS) ? date : null;
        } catch (DateTimeException exception) {
            return null;
        }
    }

    static String accept(String proposed, String evidence, LocalDate reference) {
        if (proposed == null || evidence == null) return null;
        try {
            LocalDate supported = supportedDate(evidence.strip(), reference);
            if (supported == null || supported.getYear() < 1000 || supported.getYear() > 9999) return null;
            return supported.toString().equals(proposed) ? proposed : null;
        } catch (DateTimeException exception) {
            return null;
        }
    }

    private static LocalDate supportedDate(String evidence, LocalDate reference) {
        if (ISO.matcher(evidence).matches()) return LocalDate.parse(evidence);
        var korean = KOREAN.matcher(evidence);
        if (korean.matches()) {
            return LocalDate.of(Integer.parseInt(korean.group(1)),
                    Integer.parseInt(korean.group(2)), Integer.parseInt(korean.group(3)));
        }
        if (reference == null) return null;
        return switch (evidence) {
            case "오늘" -> reference;
            case "내일" -> reference.plusDays(1);
            case "모레" -> reference.plusDays(2);
            default -> null;
        };
    }
}
