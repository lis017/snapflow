package com.aiworkscheduler.extraction;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvFileSource;

import java.time.LocalDate;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class DraftDatesTests {

    @Test
    void orderedAdvancedDatesCanCorrectAConflictingEconomyDraft() {
        var empty = new Draft.Field(null, null);
        var name = new Draft.Field("가상 체험단", "가상 체험단");
        var first = new Draft.Field("2026-12-20", "2026-12-20");
        var second = new Draft.Field("2026-12-22", "2026-12-22");
        var conflicting = new Draft(name, empty, second, first, empty);
        var corrected = new Draft(name, empty, first, second, empty);
        org.junit.jupiter.api.Assertions.assertTrue(conflicting.needsPhotoReview());
        org.junit.jupiter.api.Assertions.assertFalse(corrected.needsPhotoReview());
        org.junit.jupiter.api.Assertions.assertTrue(corrected.keepsValidatedPhotoValues(conflicting));
        org.junit.jupiter.api.Assertions.assertFalse(new Draft(name, empty, first, empty, empty)
                .keepsValidatedPhotoValues(conflicting));
    }

    @Test
    void anExplicitDateSuggestionCanBeReturnedWithoutMakingItAConfirmedValue() {
        var empty = new Draft.Field(null, null);
        var name = new Draft.Field("가상 체험단", "가상 체험단");
        var visit = new Draft.Field("2027-01-10", "2027-01-10");
        var unsigned = new Draft.Field(null, "리뷰 마감 1월 12일");
        var first = new Draft(name, empty, visit, unsigned, empty);
        var advanced = first.suggestPhotoMonthDays();
        org.junit.jupiter.api.Assertions.assertTrue(first.needsPhotoReview());
        org.junit.jupiter.api.Assertions.assertFalse(advanced.needsPhotoReview());
        assertEquals("2027-01-12", advanced.reviewDueDate().suggestedValue());
        assertNull(advanced.reviewDueDate().value());
    }

    @Test
    void photoStatusEvidenceIsKeptWhenTheStatusCannotBeConfirmed() throws Exception {
        var json = new com.fasterxml.jackson.databind.ObjectMapper().readTree("""
                {"name":{"value":"가상 체험단","evidence":"가상 체험단"},
                 "status":{"value":"UNKNOWN","evidence":"확인 중"},
                 "visitDate":{"value":null,"evidence":null},
                 "reviewDueDate":{"value":null,"evidence":null},
                 "reapplyDate":{"value":null,"evidence":null}}
                """);
        var draft = Draft.from(json, null, null);
        assertNull(draft.status().value());
        assertEquals("확인 중", draft.status().evidence());
        org.junit.jupiter.api.Assertions.assertTrue(draft.needsPhotoReview());
    }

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
    void unresolvedEvidenceWithDifferentYearPreventsSuggestion() {
        var empty = new Draft.Field(null, null);
        var visit = new Draft.Field("2026-12-20", "방문일 2026-12-20");
        var review = new Draft.Field(null, "리뷰 마감 12월 22일");
        var reapply = new Draft.Field(null, "재신청 가능일 2027.01.05");
        var draft = new Draft(empty, empty, visit, review, reapply);
        assertNull(draft.suggestPhotoMonthDays().reviewDueDate().suggestedValue());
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
