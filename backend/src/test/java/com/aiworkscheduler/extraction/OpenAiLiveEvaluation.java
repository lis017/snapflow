package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.LocalDate;
import java.util.Arrays;
import java.util.Objects;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// Run explicitly with -Dtest=OpenAiLiveEvaluation. The default Maven suite skips this class.
class OpenAiLiveEvaluation {

    @Test
    void syntheticText() throws Exception {
        String key = System.getenv("OPENAI_API_KEY");
        assertTrue(key != null && !key.isBlank(), "Set OPENAI_API_KEY for the explicit live evaluation");
        String model = System.getenv().getOrDefault("OPENAI_MODEL", "gpt-5.4-mini-2026-03-17");
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5)).build());
        factory.setReadTimeout(Duration.ofSeconds(35));
        var client = new OpenAiExtraction(RestClient.builder().requestFactory(factory), new ObjectMapper(), key, model);
        var source = new ClassPathResource("extraction/synthetic-message.txt")
                .getContentAsString(StandardCharsets.UTF_8).stripTrailing();
        Draft draft = client.extract(source, null, LocalDate.parse("2026-12-21"));
        assertEquals("가상 체험단", draft.name().value());
        assertEquals("SELECTED", draft.status().value());
        assertEquals("2026-12-20", draft.visitDate().value());
        assertEquals("2026-12-22", draft.reviewDueDate().value());
        assertNull(draft.reapplyDate().value());
    }

    @Test
    void blankModelUsesSolAndBaselineModelsAreRejected() {
        assertEquals("gpt-6.2-sol", qualityCandidate(null, "fixture-primary", "fixture-economy"));
        assertEquals("gpt-6.2-sol", qualityCandidate("  ", "fixture-primary", "fixture-economy"));
        assertEquals("gpt-6.3-astra", qualityCandidate(" gpt-6.3-astra ", "fixture-primary", "fixture-economy"));
        assertThrows(IllegalArgumentException.class,
                () -> qualityCandidate("fixture-primary", "fixture-primary", "fixture-economy"));
        assertThrows(IllegalArgumentException.class,
                () -> qualityCandidate("fixture-economy", "fixture-primary", "fixture-economy"));
    }

    private static String qualityCandidate(String configured, String primary, String economy) {
        String candidate = configured == null || configured.isBlank() ? "gpt-6.2-sol" : configured.strip();
        if (candidate.equals(primary) || candidate.equals(economy)) {
            throw new IllegalArgumentException("Select a candidate distinct from both baseline models");
        }
        return candidate;
    }

    @Test
    void compareSyntheticPhotos() throws Exception {
        String key = System.getenv("OPENAI_API_KEY");
        assertTrue(key != null && !key.isBlank(), "Set OPENAI_API_KEY for the explicit live evaluation");
        String fixtureDirectory = System.getenv("SNAPFLOW_PHOTO_EVAL_DIR");
        assertTrue(fixtureDirectory != null && !fixtureDirectory.isBlank(), "Set SNAPFLOW_PHOTO_EVAL_DIR");
        Path fixtures = Path.of(fixtureDirectory);
        var json = new ObjectMapper();
        var gold = json.readTree(fixtures.resolve("photo-gold.json").toFile());
        assertTrue(gold.isArray() && gold.size() >= 3 && gold.size() <= 6, "Use three to six synthetic photos");

        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5)).build());
        factory.setReadTimeout(Duration.ofSeconds(50));
        String primary = System.getenv().getOrDefault("OPENAI_MODEL", "gpt-5.4-mini-2026-03-17");
        String economy = System.getenv().getOrDefault("OPENAI_EXTRACTION_PHOTO_ECONOMY_MODEL", "gpt-6-luna");
        String candidate = qualityCandidate(System.getenv("OPENAI_EXTRACTION_PHOTO_REANALYSIS_MODEL"), primary, economy);
        var original = new OpenAiExtraction(RestClient.builder().requestFactory(factory), json, key, primary, economy, "");
        var enhanced = new OpenAiExtraction(RestClient.builder().requestFactory(factory), json, key, primary,
                economy, candidate);
        var reference = LocalDate.parse("2027-01-10");
        int[] correct = new int[3];
        int[] wrongValues = new int[3];
        for (int photo = 0; photo < gold.size(); photo++) {
            String name = "photo-" + (photo + 1) + ".png";
            byte[] png = Files.readAllBytes(fixtures.resolve(name));
            assertTrue(png.length <= 100_000, "Keep the synthetic evaluation under its image budget");
            var image = new MockMultipartFile("image", name, "image/png", png);
            var expected = gold.get(photo).path("values");
            assertEquals(5, expected.size());
            Draft[] drafts = {original.extract(null, image, reference, false),
                    original.extract(null, image, reference, true), enhanced.extract(null, image, reference, true)};
            for (int variant = 0; variant < drafts.length; variant++) {
                var draft = drafts[variant];
                String[] actual = {draft.name().value(), draft.status().value(), draft.visitDate().value(),
                        draft.reviewDueDate().value(), draft.reapplyDate().value()};
                for (int field = 0; field < actual.length; field++) {
                    if (Objects.equals(actual[field], expected.get(field).asText(null))) correct[variant]++;
                    else if (actual[field] != null) wrongValues[variant]++;
                }
            }
        }
        System.out.printf("photo_eval models=[%s, %s, %s] fields=%d correct=%s wrong_non_null=%s%n",
                economy, primary, candidate, gold.size() * 5, Arrays.toString(correct), Arrays.toString(wrongValues));
        assertTrue(correct[2] > Math.max(correct[0], correct[1]), "Candidate must improve exact field matches");
        assertTrue(wrongValues[2] <= Math.min(wrongValues[0], wrongValues[1]), "Candidate must not add wrong values");
    }
}
