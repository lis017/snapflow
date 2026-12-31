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
        var automatic = new Score();
        var assisted = new Score();

        for (JsonNode sample : evaluation.required("cases")) {
            if (!model.equals(sample.required("model").asText())) continue;
            assertTrue(distinctCases.add(sample.required("file").asText()), "Duplicate case identifier");
            assertEquals(200, sample.required("status").asInt(), "Provider call did not succeed");
            assertEquals(Draft.FIELDS.size(), sample.required("expected").size(), "Incomplete gold row");
            Draft original = Draft.from(sample.required("draft"), null, referenceDate);
            baseline.add(original, sample.required("expected"), false);
            Draft candidate = original.suggestPhotoMonthDays();
            automatic.add(candidate, sample.required("expected"), false);
            assisted.add(candidate, sample.required("expected"), true);
        }

        assertTrue(distinctCases.size() >= 20, "Replay needs at least 20 distinct photos");
        System.out.printf("Photo replay (%s), %d cases: baseline %d/%d wrong %d; automatic %d/%d wrong %d; assisted %d/%d wrong %d%n",
                model, distinctCases.size(), baseline.correct, baseline.total, baseline.wrong,
                automatic.correct, automatic.total, automatic.wrong, assisted.correct, assisted.total, assisted.wrong);
        assertTrue(assisted.wrong <= baseline.wrong, "Candidate introduced wrong date suggestions");
        Score candidate = Boolean.getBoolean("snapflow.photo.replay.automatic") ? automatic : assisted;
        assertTrue(candidate.correct * 100 >= candidate.total * 95, "Candidate missed 95% field accuracy");
        assertTrue(candidate.wrong <= baseline.wrong, "Candidate increased wrong entries");
    }

    private static class Score {
        int total;
        int correct;
        int wrong;

        void add(Draft draft, JsonNode expected, boolean acceptSuggestions) {
            List<Draft.Field> fields = Arrays.asList(draft.name(), draft.status(), draft.visitDate(),
                    draft.reviewDueDate(), draft.reapplyDate());
            for (int index = 0; index < fields.size(); index++) {
                total++;
                Draft.Field field = fields.get(index);
                String value = acceptSuggestions && field.value() == null ? field.suggestedValue() : field.value();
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
