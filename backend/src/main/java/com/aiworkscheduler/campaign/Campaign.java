package com.aiworkscheduler.campaign;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

import java.time.LocalDate;

public record Campaign(
        long id,
        String name,
        Status status,
        LocalDate visitDate,
        LocalDate reviewDueDate,
        LocalDate reapplyDate
) {
    public enum Status {
        APPLIED, SELECTED, VISITED, REVIEW_COMPLETED
    }

    record Input(
            @NotBlank @Size(max = 150) String name,
            @NotNull Status status,
            LocalDate visitDate,
            LocalDate reviewDueDate,
            LocalDate reapplyDate
    ) {
        Campaign toCampaign(long id) {
            return new Campaign(id, name.strip(), status, visitDate, reviewDueDate, reapplyDate);
        }
    }
}
