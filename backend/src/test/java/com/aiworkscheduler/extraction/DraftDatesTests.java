package com.aiworkscheduler.extraction;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvFileSource;

import java.time.LocalDate;

import static org.junit.jupiter.api.Assertions.assertEquals;

class DraftDatesTests {

    @ParameterizedTest(name = "{0}")
    @CsvFileSource(resources = "/extraction/dates.tsv", delimiter = '\t', ignoreLeadingAndTrailingWhitespace = false)
    void acceptance(String id, String proposed, String evidence, LocalDate reference, String expected) {
        assertEquals(expected, DraftDates.accept(proposed, evidence, reference), id);
    }
}
