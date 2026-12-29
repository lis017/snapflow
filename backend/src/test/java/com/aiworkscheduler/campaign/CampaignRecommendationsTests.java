package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.method.annotation.AuthenticationPrincipalArgumentResolver;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static com.aiworkscheduler.campaign.CampaignRecommendations.Theme.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class CampaignRecommendationsTests {
    private static final Clock NOW = Clock.fixed(Instant.parse("2026-12-30T15:00:00Z"), ZoneOffset.UTC);
    private CampaignRecommendations endpoint;

    @AfterEach
    void clearPrincipal() {
        if (endpoint != null) endpoint.close();
        SecurityContextHolder.clearContext();
    }

    @Test
    void selectsOwnedActionableDatesAcrossYearBoundaryAndSurvivesThemeChange() throws Exception {
        var database = new DriverManagerDataSource("jdbc:h2:mem:campaign_recommendations;DB_CLOSE_DELAY=-1", "sa", "");
        var jdbc = new JdbcTemplate(database);
        jdbc.execute("""
                CREATE TABLE campaign (id BIGINT, owner_id BIGINT, name VARCHAR(100), status VARCHAR(30),
                    visit_date DATE, review_due_date DATE, reapply_date DATE)
                """);
        jdbc.execute("""
                INSERT INTO campaign VALUES
                    (1, 7, '리뷰 예정', 'VISITED', DATE '2026-12-31', DATE '2026-12-31', NULL),
                    (2, 7, '방문 예정', 'SELECTED', DATE '2026-12-31', NULL, NULL),
                    (3, 7, '재지원 예정', 'REVIEW_COMPLETED', NULL, DATE '2026-12-31', DATE '2027-01-06'),
                    (4, 7, '범위 밖', 'SELECTED', NULL, DATE '2027-01-07', NULL),
                    (5, 8, '다른 계정', 'SELECTED', DATE '2026-12-31', DATE '2026-12-31', NULL),
                    (6, 7, '기한 지남', 'SELECTED', DATE '2026-12-30', NULL, NULL),
                    (7, 7, '선정 대기', 'APPLIED', DATE '2026-12-31', NULL, NULL)
                """);
        var account = mock(AccountPrincipal.class);
        when(account.id()).thenReturn(7L);
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(account, "fixture"));
        var json = new ObjectMapper().findAndRegisterModules().disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        endpoint = new CampaignRecommendations(JdbcClient.create(database), NOW, mock(DiscoverCopy.class));
        var mvc = MockMvcBuilders.standaloneSetup(endpoint)
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver())
                .setMessageConverters(new MappingJackson2HttpMessageConverter(json)).build();

        mvc.perform(get("/api/campaigns/recommendations"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.asOf").value("2026-12-31"))
                .andExpect(jsonPath("$.through").value("2027-01-06"))
                .andExpect(jsonPath("$.status").value("complete"))
                .andExpect(jsonPath("$.title").value("먼저 챙길 일정"))
                .andExpect(jsonPath("$.refreshAfterMs").value(86_400_000))
                .andExpect(jsonPath("$.items.length()").value(3))
                .andExpect(jsonPath("$.items[0].theme").value("REVIEW"))
                .andExpect(jsonPath("$.items[1].theme").value("VISIT"))
                .andExpect(jsonPath("$.items[2].daysRemaining").value(6));
        mvc.perform(get("/api/campaigns/recommendations").param("theme", "REAPPLY"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items.length()").value(1))
                .andExpect(jsonPath("$.items[0].campaignId").value(3));
        mvc.perform(get("/api/campaigns/recommendations").param("theme", "UNKNOWN"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void parallelCatalogKeepsSuccessfulResultsAndCancelsSlowStage() throws Exception {
        var copy = mock(DiscoverCopy.class);
        when(copy.enabled()).thenReturn(true);
        when(copy.generate(ALL)).thenThrow(new IllegalStateException());
        endpoint = spy(new CampaignRecommendations(mock(JdbcClient.class), NOW, copy));
        var started = new CountDownLatch(3);
        var cancelled = new CountDownLatch(1);
        var today = LocalDate.of(2026, 12, 31);
        var item = new CampaignRecommendations.Item(1, "합성 리뷰", REVIEW, today, 0);
        doAnswer(call -> {
            started.countDown();
            assertTrue(started.await(500, TimeUnit.MILLISECONDS));
            return List.of(item);
        }).when(endpoint).eligible(7, REVIEW, today, today.plusDays(6));
        doAnswer(call -> {
            started.countDown();
            try {
                new CountDownLatch(1).await();
                return List.of();
            } catch (InterruptedException timeout) {
                cancelled.countDown();
                Thread.currentThread().interrupt();
                return List.of();
            }
        }).when(endpoint).eligible(7, VISIT, today, today.plusDays(6));
        doAnswer(call -> {
            started.countDown();
            throw new IllegalStateException();
        }).when(endpoint).eligible(7, REAPPLY, today, today.plusDays(6));
        var user = mock(AccountPrincipal.class);
        when(user.id()).thenReturn(7L);
        var result = endpoint.recommend(user, ALL).getBody();
        assertEquals("partial", result.status());
        assertEquals(List.of(item), result.items());
        assertEquals("먼저 챙길 일정", result.title());
        assertTrue(cancelled.await(500, TimeUnit.MILLISECONDS));

        when(copy.generate(REVIEW)).thenReturn(new DiscoverCopy.Wording("마감부터", "가까운 리뷰부터 살펴보세요."));
        var recovered = endpoint.recommend(user, REVIEW).getBody();
        assertEquals("complete", recovered.status());
        assertEquals("마감부터", recovered.title());
        assertEquals(List.of(item), recovered.items());
    }
}
