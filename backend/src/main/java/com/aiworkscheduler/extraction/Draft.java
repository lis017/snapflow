package com.aiworkscheduler.extraction;

import com.aiworkscheduler.campaign.Campaign;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;

record Draft(Field name, Field status, Field visitDate, Field reviewDueDate, Field reapplyDate) {

    static final List<String> FIELDS = List.of("name", "status", "visitDate", "reviewDueDate", "reapplyDate");
    private static final Pattern VISIT_LABEL = Pattern.compile("^방문일(?:\\s*[:：]\\s*|\\s+)(.+)$");
    private static final Pattern REVIEW_LABEL = Pattern.compile("^리뷰\\s*(?:마감(?:일)?|제출 기한)(?:\\s*[:：]\\s*|\\s+)(.+)$");
    private static final Pattern REAPPLY_LABEL = Pattern.compile("^재(?:신청|지원)\\s*가능일(?:\\s*[:：]\\s*|\\s+)(.+)$");

    private static final Pattern EXPLICIT_YEAR = Pattern.compile("(?<![0-9])([0-9]{4})(?=[-./]\\s*[0-9]{1,2}\\s*[-./]\\s*[0-9]{1,2}(?![0-9])|년\\s*[0-9]{1,2}월\\s*[0-9]{1,2}일)");

    static Draft from(JsonNode result, String source, LocalDate reference) {
        if (result == null || !result.isObject() || result.size() != FIELDS.size()) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }
        Field name = read(result, "name", source);
        Field status = read(result, "status", source);
        return new Draft(
                name.value() != null && name.value().length() <= 150 && name.evidence().contains(name.value()) ? name : Field.EMPTY,
                validatedStatus(status, source == null),
                validatedDate(read(result, "visitDate", source), reference),
                validatedDate(read(result, "reviewDueDate", source), reference),
                validatedDate(read(result, "reapplyDate", source), reference)
        );
    }

    boolean needsPhotoReview() {
        return name.value() == null || hasPhotoDateConflict()
                || java.util.stream.Stream.of(status, visitDate, reviewDueDate, reapplyDate)
                .anyMatch(field -> field.value() == null && field.suggestedValue() == null && field.evidence() != null);
    }

    boolean keepsValidatedPhotoValues(Draft prior) {
        boolean preservesDates = prior.hasPhotoDateConflict()
                ? visitDate.value() != null && reviewDueDate.value() != null && !hasPhotoDateConflict()
                : keepsValue(visitDate, prior.visitDate) && keepsValue(reviewDueDate, prior.reviewDueDate);
        return keepsValue(name, prior.name) && keepsValue(status, prior.status)
                && preservesDates && keepsValue(reapplyDate, prior.reapplyDate);
    }

    private boolean hasPhotoDateConflict() {
        return visitDate.value() != null && reviewDueDate.value() != null
                && visitDate.value().compareTo(reviewDueDate.value()) > 0;
    }

    private static boolean keepsValue(Field field, Field prior) {
        return prior.value() == null || prior.value().equals(field.value());
    }

    Draft suggestPhotoMonthDays() {
        var dateFields = List.of(visitDate, reviewDueDate, reapplyDate);
        var years = new HashSet<Integer>();
        for (Field field : dateFields) {
            if (field.value() != null) years.add(LocalDate.parse(field.value()).getYear());
            if (field.evidence() != null) {
                var explicitYears = EXPLICIT_YEAR.matcher(field.evidence());
                while (explicitYears.find()) years.add(Integer.parseInt(explicitYears.group(1)));
            }
        }
        if (years.size() > 1) return this;
        var anchors = dateFields.stream()
                .filter(field -> field.value() != null)
                .map(field -> DraftDates.explicitDate(field.evidence()))
                .filter(Objects::nonNull)
                .toList();
        Field visit = suggestMonthDay(visitDate, VISIT_LABEL, anchors);
        Field review = suggestMonthDay(reviewDueDate, REVIEW_LABEL, anchors);
        String visitValue = visit.value() == null ? visit.suggestedValue() : visit.value();
        String reviewValue = review.value() == null ? review.suggestedValue() : review.value();
        if (visitValue != null && reviewValue != null && visitValue.compareTo(reviewValue) > 0) {
            visit = visitDate;
            review = reviewDueDate;
        }
        return new Draft(name, status, visit, review, suggestMonthDay(reapplyDate, REAPPLY_LABEL, anchors));
    }


    private static Field suggestMonthDay(Field field, Pattern roleLabel, List<LocalDate> anchors) {
        if (field.value() != null || field.evidence() == null) return field;
        var match = roleLabel.matcher(field.evidence());
        if (!match.matches()) return field;
        LocalDate date = DraftDates.anchoredMonthDay(match.group(1), anchors);
        return date == null ? field : new Field(null, field.evidence(), date.toString());
    }

    private static Field validatedStatus(Field status, boolean photo) {
        if (knownStatus(status)) return status;
        return photo && status.evidence() != null ? new Field(null, status.evidence()) : Field.EMPTY;
    }

    private static boolean knownStatus(Field status) {
        for (Campaign.Status value : Campaign.Status.values()) {
            if (value.name().equals(status.value())) return true;
        }
        return false;
    }

    private static Field validatedDate(Field field, LocalDate reference) {
        if (field.value() == null || DraftDates.accept(field.value(), field.evidence(), reference) != null) {
            return field;
        }
        return new Field(null, field.evidence());
    }

    private static Field read(JsonNode result, String field, String source) {
        JsonNode node = result.path(field);
        if (!node.isObject() || node.size() != 2) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        String value = nullableText(node.path("value"));
        String evidence = nullableText(node.path("evidence"));
        if (evidence == null || evidence.length() > 180 || (source != null && !source.contains(evidence))) {
            return Field.EMPTY;
        }
        return new Field(value, evidence);
    }

    private static String nullableText(JsonNode node) {
        if (node.isNull()) return null;
        if (!node.isTextual()) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        String text = node.textValue().strip();
        return text.isEmpty() ? null : text;
    }

    record Field(String value, String evidence,
                 @JsonInclude(JsonInclude.Include.NON_NULL) String suggestedValue) {
        Field(String value, String evidence) {
            this(value, evidence, null);
        }

        private static final Field EMPTY = new Field(null, null);
    }
}
