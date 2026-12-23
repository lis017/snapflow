package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.LocalDate;
import java.util.HexFormat;
import java.util.Objects;

public record Campaign(
        long id,
        String name,
        Status status,
        LocalDate visitDate,
        LocalDate reviewDueDate,
        LocalDate reapplyDate,
        long version
) {
    @JsonProperty
    public String editTag() {
        // Old writers can update these fields without incrementing the version.
        // Only the trailing name can contain newlines.
        String snapshot = String.join("\n", Long.toString(id), Long.toString(version), status.name(),
                Objects.toString(visitDate, ""), Objects.toString(reviewDueDate, ""),
                Objects.toString(reapplyDate, ""), name);
        return "edit-" + fingerprint(snapshot);
    }

    static String fingerprint(String content) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(content.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(hash);
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is required by Java", exception);
        }
    }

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
        Campaign toCampaign(long id, long version) {
            return new Campaign(id, name.strip(), status, visitDate, reviewDueDate, reapplyDate, version);
        }
    }
}
