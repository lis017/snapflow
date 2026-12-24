package com.aiworkscheduler.extraction;

import com.aiworkscheduler.campaign.Campaign;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.util.List;

record Draft(Field name, Field status, Field visitDate, Field reviewDueDate, Field reapplyDate) {

    static final List<String> FIELDS = List.of("name", "status", "visitDate", "reviewDueDate", "reapplyDate");

    static Draft from(JsonNode result, String source, LocalDate reference) {
        if (result == null || !result.isObject() || result.size() != FIELDS.size()) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }
        return new Draft(read(result, "name"), read(result, "status"), read(result, "visitDate"),
                read(result, "reviewDueDate"), read(result, "reapplyDate")).validated(source, reference);
    }

    Draft validated(String source, LocalDate reference) {
        Field supportedName = name.supportedBy(source);
        ScheduleEvidence evidence = ScheduleEvidence.from(source, reference);
        return new Draft(
                supportedName.value() != null && supportedName.value().length() <= 150
                        && supportedName.evidence().contains(supportedName.value()) ? supportedName : Field.EMPTY,
                validatedStatus(status.supportedBy(source), source),
                validatedDate(visitDate.supportedBy(source), reference, evidence, ScheduleEvidence.Role.VISIT),
                validatedDate(reviewDueDate.supportedBy(source), reference, evidence, ScheduleEvidence.Role.REVIEW_DEADLINE),
                validatedDate(reapplyDate.supportedBy(source), reference, evidence, ScheduleEvidence.Role.REAPPLY_ELIGIBILITY)
        );
    }

    private static Field validatedStatus(Field status, String source) {
        if (status.value() == null) return status;
        if (!knownStatus(status)) return Field.EMPTY;
        if (source == null || StatusEvidence.supports(status.value(), status.evidence(), source)) return status;
        return new Field(null, status.evidence());
    }

    private static boolean knownStatus(Field status) {
        for (Campaign.Status value : Campaign.Status.values()) {
            if (value.name().equals(status.value())) return true;
        }
        return false;
    }

    private static Field validatedDate(Field field, LocalDate reference, ScheduleEvidence evidence, ScheduleEvidence.Role role) {
        if (field.value() == null || (DraftDates.accept(field.value(), field.evidence(), reference) != null
                && evidence.supports(role, field.evidence()))) {
            return field;
        }
        return new Field(null, field.evidence());
    }

    private static Field read(JsonNode result, String field) {
        JsonNode node = result.path(field);
        if (!node.isObject() || node.size() != 2) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        return new Field(nullableText(node.path("value")), nullableText(node.path("evidence")));
    }

    private static String nullableText(JsonNode node) {
        if (node.isNull()) return null;
        if (!node.isTextual()) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        String text = node.textValue().strip();
        return text.isEmpty() ? null : text;
    }

    record Field(String value, String evidence) {
        private static final Field EMPTY = new Field(null, null);

        private Field supportedBy(String source) {
            if (evidence == null || evidence.length() > 180 || (source != null && !source.contains(evidence))) {
                return EMPTY;
            }
            return this;
        }
    }
}
