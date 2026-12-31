package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

@EnabledIfSystemProperty(named = "snapflow.photo.replay", matches = ".+")
class PhotoQualityReplayTests {
    @Test
    void candidateMeetsFieldAccuracyWithoutIncreasingWrongEntries() throws Exception {
        var json = new ObjectMapper();
        JsonNode candidateEvaluation = json.readTree(Path.of(System.getProperty("snapflow.photo.replay")).toFile());
        String beforePath = System.getProperty("snapflow.photo.replay.baseline");
        boolean postprocessOnly = Boolean.getBoolean("snapflow.photo.replay.postprocessOnly");
        assertTrue(postprocessOnly || beforePath != null, "Model comparison requires a separate baseline response file");
        JsonNode baselineEvaluation = postprocessOnly ? candidateEvaluation : json.readTree(Path.of(beforePath).toFile());
        if (!postprocessOnly) assertFalse(baselineEvaluation.equals(candidateEvaluation),
                "Use postprocessOnly to replay the same capture");
        JsonNode reference = candidateEvaluation.required("referenceDate");
        LocalDate referenceDate = reference.isNull() ? null : LocalDate.parse(reference.asText());
        String imageDirectory = System.getProperty("snapflow.photo.replay.images");
        assertTrue(postprocessOnly || imageDirectory != null, "Paired model replay requires the original fixture images");
        assertEquals(candidateEvaluation.required("referenceDate"), baselineEvaluation.required("referenceDate"));
        String model = System.getProperty("snapflow.photo.replay.model", "Sol");
        String baselineModel = postprocessOnly ? model : System.getProperty("snapflow.photo.replay.baselineModel", model);
        var previousCases = samples(baselineEvaluation, baselineModel);
        var candidateCases = samples(candidateEvaluation, model);
        assertTrue(previousCases.keySet().equals(candidateCases.keySet()), "Paired response files must contain the same cases");
        assertTrue(candidateCases.size() >= 20, "Replay needs at least 20 distinct photos");

        if (!postprocessOnly) verifyDistinctProviderResponses(previousCases, candidateCases);
        var imageDigests = new HashSet<String>();
        var providerDigests = new HashSet<String>();
        var baseline = new Score();
        var automatic = new Score();
        var assisted = new Score();
        for (var entry : candidateCases.entrySet()) {
            JsonNode previous = previousCases.get(entry.getKey());
            JsonNode sample = entry.getValue();
            String digest = sample.required("sha256").asText().toLowerCase(Locale.ROOT);
            assertTrue(digest.matches("[a-f0-9]{64}"), "Image digest is required for quality replay");
            assertEquals(digest, previous.required("sha256").asText().toLowerCase(Locale.ROOT), "Paired image content differs");
            assertTrue(imageDigests.add(digest), "Image bytes were repeated under another file name");
            if (imageDirectory != null) {
                String file = entry.getKey();
                assertTrue(file.matches("case-[0-9]{2}\\.png"), "Invalid fixture file name");
                byte[] bytes = Files.readAllBytes(Path.of(imageDirectory).resolve(file));
                assertEquals(digest, PhotoCandidateExperiment.digest(bytes), "Fixture differs from the recorded photo");
                assertTrue(providerDigests.add(PhotoCandidateExperiment.providerInputDigest(file, bytes)),
                        "Normalized provider input was repeated");
            }
            JsonNode gold = sample.required("expected");
            assertTrue(gold.equals(previous.required("expected")), "Paired gold differs");
            assertTrue(PhotoCandidateExperiment.validGold(gold), "Invalid gold row");
            Draft original = Draft.from(previous.required("draft"), null, referenceDate);
            Draft candidate = Draft.from(sample.required("draft"), null, referenceDate).suggestPhotoMonthDays();
            baseline.add(original, gold, false);
            automatic.add(candidate, gold, false);
            assisted.add(candidate, gold, true);
        }

        System.out.printf("Photo replay (%s), %d cases: baseline %d/%d wrong %d; automatic %d/%d wrong %d; assisted %d/%d wrong %d%n",
                model, candidateCases.size(), baseline.correct, baseline.total, baseline.wrong,
                automatic.correct, automatic.total, automatic.wrong, assisted.correct, assisted.total, assisted.wrong);
        assertTrue(assisted.wrong <= automatic.wrong, "Candidate introduced wrong date suggestions");
        Score candidate = Boolean.getBoolean("snapflow.photo.replay.automatic") ? automatic : assisted;
        assertTrue(candidate.correct * 100 >= candidate.total * 95, "Candidate missed 95% field accuracy");
        assertTrue(candidate.wrong <= baseline.wrong, "Candidate increased wrong entries");
    }

    private static void verifyDistinctProviderResponses(Map<String, JsonNode> baseline, Map<String, JsonNode> candidate) {
        var ids = new HashSet<String>();
        for (var group : List.of(baseline, candidate)) {
            for (JsonNode sample : group.values()) {
                String id = sample.path("responseId").asText();
                assertTrue(!id.isBlank() && ids.add(id), "Model comparison requires unique provider response IDs");
            }
        }
    }

    private static Map<String, JsonNode> samples(JsonNode evaluation, String model) {
        var cases = new LinkedHashMap<String, JsonNode>();
        for (JsonNode sample : evaluation.required("cases")) {
            if (!model.equals(sample.required("model").asText())) continue;
            assertEquals(200, sample.required("status").asInt(), "Provider call did not succeed");
            assertTrue(cases.putIfAbsent(sample.required("file").asText(), sample) == null, "Duplicate case identifier");
        }
        return cases;
    }

    private static class Score {
        int total;
        int correct;
        int wrong;

        void add(Draft draft, JsonNode expected, boolean acceptSuggestions) {
            List<Draft.Field> fields = List.of(draft.name(), draft.status(), draft.visitDate(),
                    draft.reviewDueDate(), draft.reapplyDate());
            for (int index = 0; index < fields.size(); index++) {
                total++;
                Draft.Field field = fields.get(index);
                String value = acceptSuggestions && field.value() == null ? field.suggestedValue() : field.value();
                JsonNode gold = expected.get(index);
                String target = gold.isNull() ? null : gold.asText();
                if (Objects.equals(value, target)) {
                    correct++;
                } else if (value != null) {
                    wrong++;
                }
            }
        }
    }
}
