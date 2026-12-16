package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDate;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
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
}
