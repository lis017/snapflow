package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class SearchAnswerTests {
    private final ObjectMapper json = new ObjectMapper();

    @Test
    void imageQuestionRunsBothSearchesAndKeepsOnlyRetrievedReferences() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        when(providers.plan(eq("사진 속 꽃의 관리법"), startsWith("data:image/png;base64,")))
                .thenReturn(json.readTree("""
                        [{"kind":"web","query":"관리법"},{"kind":"image","query":"꽃 종류"}]
                        """));
        var started = new CountDownLatch(2);
        when(providers.find(any())).thenAnswer(call -> {
            SearchAnswer.Query query = call.getArgument(0);
            started.countDown();
            assertTrue(started.await(2, TimeUnit.SECONDS));
            return List.of(new SearchAnswerProviders.Hit(query.kind(), query.query(),
                    "https://example.test/" + query.kind(), "fixture", ""));
        });
        when(providers.answer(eq("사진 속 꽃의 관리법"), startsWith("data:image/png;base64,"), anyList())).thenReturn(json.readTree("""
                [{"text":"확인된 관리법","sourceIds":[1,2],"nextTool":{"tool":"reservation","sourceIds":[2]}},
                         {"text":"다른 근거","sourceIds":[1],"nextTool":{"tool":"place","sourceIds":[2]}},
                         {"text":"잘못된 도구","sourceIds":[1],"nextTool":{"tool":"book","sourceIds":[1]}},
                         {"text":"URL 주입","sourceIds":[1],"nextTool":{"tool":"place","sourceIds":[1],"url":"https://example.test"}},
                         {"text":"없는 출처","sourceIds":[99]}]
                """));
        var endpoint = new SearchAnswer(providers, 1);
        var mvc = MockMvcBuilders.standaloneSetup(endpoint).build();
        try {
            var bytes = new ByteArrayOutputStream();
            ImageIO.write(new BufferedImage(4, 4, BufferedImage.TYPE_INT_RGB), "png", bytes);
            var image = new MockMultipartFile("image", "test.png", "image/png", bytes.toByteArray());
            mvc.perform(multipart("/api/campaigns/search-answer").file(image)
                            .param("question", "사진 속 꽃의 관리법").param("consent", "true"))
                    .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(jsonPath("$.status").value("complete"))
                    .andExpect(jsonPath("$.sections.length()").value(4))
                    .andExpect(jsonPath("$.sections[*].nextTool").isEmpty())
                    .andExpect(jsonPath("$.sections[0].sourceIds[1]").value(2))
                    .andExpect(jsonPath("$.sources[1].kind").value("image"));
            mvc.perform(multipart("/api/campaigns/search-answer")
                            .param("question", "두 번째 질문").param("consent", "true"))
                    .andExpect(status().isTooManyRequests());
            verify(providers, times(1)).plan(anyString(), anyString());
        } finally {
            endpoint.shutdown();
        }
    }

    @Test
    void failedBranchAndInvalidAnswerStillReturnUsableSource() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        when(providers.plan(anyString(), isNull())).thenReturn(json.readTree("""
                [{"kind":"web","query":"성공"},{"kind":"image","query":"실패"}]
                """));
        when(providers.find(new SearchAnswer.Query("web", "성공"))).thenReturn(List.of(
                new SearchAnswerProviders.Hit("web", "원문", "https://example.test/web", "", "")));
        when(providers.find(new SearchAnswer.Query("image", "실패"))).thenThrow(new IllegalStateException());
        when(providers.answer(anyString(), isNull(), anyList())).thenReturn(json.readTree("""
                [{"text":"잘못된 답변","sourceIds":[0]},{"text":null,"sourceIds":[1]},{"text":"본문 근거 없음","sourceIds":[1]}]
                """));
        var endpoint = new SearchAnswer(providers, 1);
        try {
            MockMvcBuilders.standaloneSetup(endpoint).build()
                    .perform(multipart("/api/campaigns/search-answer").param("question", "검색 질문").param("consent", "true"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("sources_only"))
                    .andExpect(jsonPath("$.sections").isEmpty()).andExpect(jsonPath("$.sources.length()").value(1));
        } finally {
            endpoint.shutdown();
        }
    }

    @Test
    void reservationQuestionNeverDisplaysUnverifiedWebAvailability() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        when(providers.plan(anyString(), isNull())).thenReturn(json.readTree("""
                [{"kind":"web","query":"합성 식당 예약"}]
                """));
        when(providers.find(any())).thenReturn(List.of(new SearchAnswerProviders.Hit("web", "오래된 공지",
                "https://example.test/place", "지난 행사 안내", "")));
        when(providers.answer(anyString(), isNull(), anyList())).thenReturn(json.readTree("""
                [{"text":"오늘 19:00 예약 가능","sourceIds":[1],"nextTool":{"tool":"reservation","sourceIds":[1]}}]
                """));
        when(providers.answer(eq("오늘 저녁 7시에 네 명 앉을 수 있어?"), isNull(), anyList())).thenReturn(json.readTree("""
                [{"text":"오늘 19:00 예약 가능","sourceIds":[1]}]
                """));
        when(providers.answer(eq("Where can I buy this book?"), isNull(), anyList())).thenReturn(json.readTree("""
                [{"text":"The book is sold at the store.","sourceIds":[1]}]
                """));
        var endpoint = new SearchAnswer(providers, 3);
        try {
            var mvc = MockMvcBuilders.standaloneSetup(endpoint).build();
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", "예약 빈 시간이 있나요?")
                            .param("consent", "true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.sections[0].text").value("웹 출처를 확인했습니다. 예약 가능 시간은 아래에서 별도로 조회해 주세요."))
                    .andExpect(jsonPath("$.sections[0].nextTool.tool").value("reservation"))
                    .andExpect(jsonPath("$.sections[0].sourceIds[0]").value(1));
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", "오늘 저녁 7시에 네 명 앉을 수 있어?")
                            .param("consent", "true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.sections[0].text").value("웹 출처를 확인했습니다. 예약 가능 시간은 아래에서 별도로 조회해 주세요."))
                    .andExpect(jsonPath("$.sections[0].nextTool").doesNotExist());
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", "Where can I buy this book?")
                            .param("consent", "true"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.sections[0].text").value("The book is sold at the store."));
        } finally {
            endpoint.shutdown();
        }
    }

    @Test
    void partialResultMatchesTheMobileReplayContract() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        when(providers.plan(anyString(), isNull())).thenReturn(json.readTree("""
                [{"kind":"web","query":"관리법"},{"kind":"image","query":"꽃"},{"kind":"web","query":"실패"}]
                """));
        when(providers.find(new SearchAnswer.Query("web", "실패"))).thenThrow(new IllegalStateException());
        when(providers.find(new SearchAnswer.Query("web", "관리법"))).thenReturn(List.of(
                new SearchAnswerProviders.Hit("web", "합성 관리법 출처", "https://example.test/web", "토양 표면이 마르면 물을 주세요.", "")));
        when(providers.find(new SearchAnswer.Query("image", "꽃"))).thenReturn(List.of(
                new SearchAnswerProviders.Hit("image", "합성 근거", "https://example.test/source", "", "https://example.test/photo")));
        when(providers.answer(anyString(), isNull(), anyList())).thenReturn(json.readTree("""
                [{"text":"합성 관리법","sourceIds":[1],"nextTool":{"tool":"compare","sourceIds":[1]}}]
                """));
        String fixture = java.nio.file.Files.readString(java.nio.file.Path.of(
                "..", "frontend", "scripts", "fixtures", "search-answer-partial.json"));
        var endpoint = new SearchAnswer(providers, 1);
        try {
            MockMvcBuilders.standaloneSetup(endpoint).build()
                    .perform(multipart("/api/campaigns/search-answer").param("question", "검색 질문").param("consent", "true"))
                    .andExpect(status().isOk()).andExpect(content().json(fixture, true));
        } finally {
            endpoint.shutdown();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"null", "5", "\"fixture@example.test\"", "\"010.1234.5678\"",
            "\"010/1234·5678\"", "\"010‐1234‐5678\"", "\"연락처 1234-5678\""})
    void invalidPlanNeverSendsOriginalQuestionToSearchProvider(String queryJson) throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        when(providers.plan(anyString(), isNull())).thenReturn(json.readTree("""
                [{"kind":"web","query":"관리법"},{"kind":"web","query":%s}]
                """.formatted(queryJson)));
        var endpoint = new SearchAnswer(providers, 1);
        try {
            MockMvcBuilders.standaloneSetup(endpoint).build()
                    .perform(multipart("/api/campaigns/search-answer").param("question", "합성 질문")
                            .param("consent", "true"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("unavailable"));
            verify(providers, never()).find(any());
        } finally {
            endpoint.shutdown();
        }
    }

    @Test
    void lengthLimitCountsBrowserLineEndingsOnce() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        when(providers.configured()).thenReturn(true);
        String firstLine = "가".repeat(250);
        String secondLine = "나".repeat(249);
        var endpoint = new SearchAnswer(providers, 1);
        try {
            var mvc = MockMvcBuilders.standaloneSetup(endpoint).build();
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", firstLine + "\r\n" + secondLine)
                    .param("consent", "true")).andExpect(status().isOk());
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", firstLine + "\r\n" + secondLine + "다")
                    .param("consent", "true")).andExpect(status().isBadRequest());
            verify(providers).plan(firstLine + "\n" + secondLine, null);
        } finally {
            endpoint.shutdown();
        }
    }

    @Test
    void disabledAndUnconsentedRequestsDoNotCallModel() throws Exception {
        var providers = mock(SearchAnswerProviders.class);
        var endpoint = new SearchAnswer(providers, 0);
        try {
            var mvc = MockMvcBuilders.standaloneSetup(endpoint).build();
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", "검색 질문"))
                    .andExpect(status().isBadRequest());
            mvc.perform(multipart("/api/campaigns/search-answer").param("question", "검색 질문").param("consent", "true"))
                    .andExpect(status().isServiceUnavailable());
            verifyNoInteractions(providers);
        } finally {
            endpoint.shutdown();
        }
    }
}
