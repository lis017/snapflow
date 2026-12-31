package com.aiworkscheduler.extraction;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvFileSource;

import java.time.LocalDate;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class DraftDatesTests {

    @ParameterizedTest(name = "{0}")
    @CsvFileSource(resources = "/extraction/dates.tsv", delimiter = '\t', ignoreLeadingAndTrailingWhitespace = false)
    void acceptance(String id, String proposed, String evidence, LocalDate reference, String expected) {
        assertEquals(expected, DraftDates.accept(proposed, evidence, reference), id);
    }

    @Test
    void aPhotoCanRecoverMonthDayFromExplicitDatesInThatDraft() {
        var anchor = LocalDate.parse("2027-01-23");
        assertEquals(LocalDate.parse("2027-01-14"), DraftDates.anchoredMonthDay("1월 14일", List.of(anchor)));
        assertEquals(LocalDate.parse("2027-01-14"), DraftDates.anchoredMonthDay("1/14", List.of(anchor)));
        assertEquals(LocalDate.parse("2027-01-14"), DraftDates.anchoredMonthDay("1-14", List.of(anchor)));
    }

    @Test
    void unanchoredConflictingOrInvalidDatesStayEmpty() {
        var anchor = LocalDate.parse("2027-01-23");
        assertNull(DraftDates.anchoredMonthDay("1/14", List.of()));
        assertNull(DraftDates.anchoredMonthDay("1/14", List.of(anchor, anchor.minusYears(1))));
        assertNull(DraftDates.anchoredMonthDay("12/31", List.of(anchor)));
        assertNull(DraftDates.anchoredMonthDay("2/29", List.of(anchor)));
        assertNull(DraftDates.anchoredMonthDay("1/14 또는 1/17", List.of(anchor)));
    }
}
