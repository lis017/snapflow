package com.aiworkscheduler.extraction;

import com.aiworkscheduler.campaign.Campaign;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.util.List;
import java.util.Objects;

record Draft(Field name, Field status, Field visitDate, Field reviewDueDate, Field reapplyDate) {

    static final List<String> FIELDS = List.of("name", "status", "visitDate", "reviewDueDate", "reapplyDate");

    static Draft from(JsonNode result, String source, LocalDate reference) {
        if (result == null || !result.isObject() || result.size() != FIELDS.size()) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }
        Field name = read(result, "name", source);
        Field status = read(result, "status", source);
        return new Draft(
                name.value() != null && name.value().length() <= 150 && name.evidence().contains(name.value()) ? name : Field.EMPTY,
                knownStatus(status) ? status : Field.EMPTY,
                validatedDate(read(result, "visitDate", source), reference),
                validatedDate(read(result, "reviewDueDate", source), reference),
                validatedDate(read(result, "reapplyDate", source), reference)
        );
    }

    Draft suggestPhotoMonthDays() {
        var anchors = List.of(visitDate, reviewDueDate, reapplyDate).stream()
                .filter(field -> field.value() != null)
                .map(field -> DraftDates.explicitDate(field.evidence()))
                .filter(Objects::nonNull)
                .toList();
        return new Draft(name, status, suggestMonthDay(visitDate, anchors),
                suggestMonthDay(reviewDueDate, anchors), suggestMonthDay(reapplyDate, anchors));
    }

    private static Field suggestMonthDay(Field field, List<LocalDate> anchors) {
        if (field.value() != null) return field;
        LocalDate date = DraftDates.anchoredMonthDay(field.evidence(), anchors);
        return date == null ? field : new Field(null, field.evidence(), date.toString());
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
