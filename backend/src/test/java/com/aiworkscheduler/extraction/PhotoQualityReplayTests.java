package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;

import java.nio.file.Path;
import java.time.LocalDate;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

@EnabledIfSystemProperty(named = "snapflow.photo.replay", matches = ".+")
class PhotoQualityReplayTests {
    @Test
    void candidateMeetsFieldAccuracyWithoutIncreasingWrongEntries() throws Exception {
        Path path = Path.of(System.getProperty("snapflow.photo.replay"));
        JsonNode evaluation = new ObjectMapper().readTree(path.toFile());
        LocalDate referenceDate = LocalDate.parse(evaluation.required("referenceDate").asText());
        String model = System.getProperty("snapflow.photo.replay.model", "Sol");
        Set<String> distinctCases = new HashSet<>();
        var baseline = new Score();
        var candidate = new Score();

        for (JsonNode sample : evaluation.required("cases")) {
            if (!model.equals(sample.required("model").asText())) continue;
            assertTrue(distinctCases.add(sample.required("file").asText()), "Duplicate case identifier");
            assertEquals(200, sample.required("status").asInt(), "Provider call did not succeed");
            assertEquals(Draft.FIELDS.size(), sample.required("expected").size(), "Incomplete gold row");
            Draft original = Draft.from(sample.required("draft"), null, referenceDate);
            baseline.add(original, sample.required("expected"));
            candidate.add(original.resolvePhotoMonthDays(), sample.required("expected"));
        }

        assertTrue(distinctCases.size() >= 20, "Replay needs at least 20 distinct photos");
        System.out.printf("Photo replay (%s): %d cases, baseline %d/%d with %d wrong, candidate %d/%d with %d wrong%n",
                model, distinctCases.size(), baseline.correct, baseline.total, baseline.wrong,
                candidate.correct, candidate.total, candidate.wrong);
        assertTrue(candidate.correct * 100 >= candidate.total * 95, "Candidate missed 95% field accuracy");
        assertTrue(candidate.wrong <= baseline.wrong, "Candidate increased wrong entries");
    }

    private static class Score {
        int total;
        int correct;
        int wrong;

        void add(Draft draft, JsonNode expected) {
            List<String> actual = Arrays.asList(draft.name().value(), draft.status().value(), draft.visitDate().value(),
                    draft.reviewDueDate().value(), draft.reapplyDate().value());
            for (int index = 0; index < actual.size(); index++) {
                total++;
                String value = actual.get(index);
                JsonNode gold = expected.get(index);
                String target = gold.isNull() ? null : gold.asText();
                if (java.util.Objects.equals(value, target)) {
                    correct++;
                } else if (value != null) {
                    wrong++;
                }
            }
        }
    }
}
