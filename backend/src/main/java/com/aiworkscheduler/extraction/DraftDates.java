package com.aiworkscheduler.extraction;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.regex.Pattern;

final class DraftDates {
    private static final Pattern ISO = Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}");
    private static final Pattern KOREAN = Pattern.compile("([0-9]{4})년\\s*([0-9]{1,2})월\\s*([0-9]{1,2})일");

    private DraftDates() {}

    static String accept(String proposed, String evidence, LocalDate reference) {
        if (proposed == null) return null;
        return proposed.equals(canonical(evidence, reference)) ? proposed : null;
    }

    static String canonical(String evidence, LocalDate reference) {
        if (evidence == null) return null;
        try {
            LocalDate supported = supportedDate(evidence.strip(), reference);
            if (supported == null || supported.getYear() < 1000 || supported.getYear() > 9999) return null;
            return supported.toString();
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
