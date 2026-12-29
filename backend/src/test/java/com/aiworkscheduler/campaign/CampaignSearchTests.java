package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.test.web.client.MockRestServiceServer;

import javax.sql.DataSource;
import java.time.Clock;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.jsonPath;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class CampaignSearchTests {
    @Test
    void partialFailuresKeepSuccessfulBranchesAndAllFailuresReturnUnavailable() {
        var search = spy(new CampaignSearch(mock(DataSource.class), mock(CampaignSearchPlanner.class)));
        var branches = CampaignSearch.basicPlan("카페 또는 디저트");
        var match = new Campaign(10, "카페", Campaign.Status.SELECTED, null, null, null, 0);
        doReturn(List.of(new CampaignSearch.Match(match, List.of(1)))).when(search).find(7, branches, 0);
        doThrow(new IllegalStateException("fixture")).when(search).find(7, branches, 1);
        try {
            var result = search.execute(7, branches, "keyword");
            assertEquals(List.of(new CampaignSearch.Match(match, List.of(1))), result.matches());
            assertEquals(List.of(2), result.failedBranches());
            doThrow(new IllegalStateException("fixture")).when(search).find(7, branches, 0);
            var exception = assertThrows(ResponseStatusException.class, () -> search.execute(7, branches, "keyword"));
            assertEquals(HttpStatus.SERVICE_UNAVAILABLE, exception.getStatusCode());
        } finally {
            search.shutdown();
        }
    }

    @Test
    void planParserRejectsUnboundedAndUnknownFilters() throws Exception {
        var json = new ObjectMapper().findAndRegisterModules();
        var planner = new CampaignSearchPlanner(json, Clock.systemUTC(), false, "", "fixture", "");
        String plan = """
                {"branches":[{"keyword":"카페","status":"SELECTED","dateField":"REVIEW","from":"2026-12-01","through":"2026-12-31"}]}
                """;
        var branches = planner.parse(providerEnvelope(json, plan));
        assertEquals(1, branches.size());
        assertEquals(CampaignSearch.DateField.REVIEW, branches.getFirst().dateField());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("2026-12-31", "2029-12-31"))).isEmpty());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("\"keyword\"", "\"sql\""))).isEmpty());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("\"REVIEW\"", "\"0\""))).isEmpty());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("\"SELECTED\"", "\"0\""))).isEmpty());
        assertEquals(2, CampaignSearch.basicPlan("Cafe|CAFE|Dessert").size());
        assertEquals(1, CampaignSearch.basicPlan("로또는 행운").size());
        assertEquals(List.of("카페", "디저트"), CampaignSearch.basicPlan("카페　또는　디저트").stream()
                .map(CampaignSearch.Branch::keyword).toList());
        var extraSpace = new CampaignSearch.Branch("서울  카페", null, null, null, null);
        assertFalse(CampaignSearchPlanner.grounded(extraSpace, "서울 카페", java.time.LocalDate.of(2026, 12, 1)));
        var expected = CampaignSearch.basicPlan("카페 또는 디저트");
        assertFalse(CampaignSearch.coversAlternatives(expected, expected.subList(0, 1)));
        var reference = java.time.LocalDate.of(2026, 12, 1);
        assertFalse(CampaignSearchPlanner.grounded(branches.getFirst(), "카페", reference));
        assertTrue(CampaignSearchPlanner.grounded(branches.getFirst(), "선정 카페 리뷰 마감 2026-12-01 ~ 2026-12-31", reference));
        assertThrows(ResponseStatusException.class, () -> CampaignSearch.basicPlan("가|나|다|라|마"));
    }

    @Test
    void providerPlanAndFailureUseTheSameScenarioAsTheBrowserReplay() throws Exception {
        var json = new ObjectMapper().findAndRegisterModules();
        var replay = json.readTree(java.nio.file.Path.of("..", "frontend", "scripts", "fixtures",
                "campaign-search-replay.json").toFile());
        var builder = org.springframework.web.client.RestClient.builder();
        var provider = MockRestServiceServer.bindTo(builder).build();
        var request = replay.path("query").asText();
        var response = providerEnvelope(json, json.createObjectNode().set("branches", replay.path("branches")).toString());
        provider.expect(requestTo("https://api.openai.com/v1/responses"))
                .andExpect(jsonPath("$.model").value("planner-model"))
                .andExpect(jsonPath("$.store").value(replay.at("/providerRequest/store").asBoolean()))
                .andExpect(jsonPath("$.input[1].content").value(request))
                .andRespond(withSuccess(response.toString(), org.springframework.http.MediaType.APPLICATION_JSON));
        provider.expect(requestTo("https://api.openai.com/v1/responses"))
                .andRespond(withStatus(HttpStatus.valueOf(replay.path("providerFailureStatus").asInt())));
        var planner = new CampaignSearchPlanner(builder, json, Clock.systemUTC(), true, "fixture",
                "legacy", " planner-model ");
        var planned = json.convertValue(replay.path("branches"), new com.fasterxml.jackson.core.type.TypeReference<List<CampaignSearch.Branch>>() {});
        var account = mock(com.aiworkscheduler.account.AccountPrincipal.class);
        when(account.id()).thenReturn(7L);
        var found = json.treeToValue(replay.path("campaign"), Campaign.class);
        var search = spy(new CampaignSearch(mock(DataSource.class), planner));
        doReturn(List.of(new CampaignSearch.Match(found, List.of(1)))).when(search).find(7, planned, 0);
        doThrow(new IllegalStateException("fixture")).when(search).find(7, planned, 1);
        var fallback = json.convertValue(replay.path("fallbackFilters"), new com.fasterxml.jackson.core.type.TypeReference<List<CampaignSearch.Branch>>() {});
        var recovered = json.treeToValue(replay.path("fallbackCampaign"), Campaign.class);
        doReturn(List.of()).when(search).find(7, fallback, 0);
        doReturn(List.of(new CampaignSearch.Match(recovered, List.of(2)))).when(search).find(7, fallback, 1);
        try {
            var plannedResult = search.search(account, new CampaignSearch.Query(request)).getBody();
            assertNotNull(plannedResult);
            assertEquals(replay.path("plannedMode").asText(), plannedResult.mode());
            assertEquals(planned, plannedResult.filters());
            assertEquals(replay.path("failedBranches").get(0).asInt(), plannedResult.failedBranches().getFirst());
            assertEquals(found, plannedResult.matches().getFirst().campaign());
            var recoveredResult = search.search(account, new CampaignSearch.Query(request)).getBody();
            assertNotNull(recoveredResult);
            assertEquals(replay.path("fallbackMode").asText(), recoveredResult.mode());
            assertEquals(fallback, recoveredResult.filters());
            assertEquals(recovered, recoveredResult.matches().getFirst().campaign());
            provider.verify();
        } finally {
            search.shutdown();
        }
    }

    @Test
    void plannedLookupAppliesOwnerStatusDateRoleAndBothRangeBoundaries() {
        var source = new org.springframework.jdbc.datasource.DriverManagerDataSource(
                "jdbc:h2:mem:campaign_search_filters;DB_CLOSE_DELAY=-1", "sa", "");
        var jdbc = new org.springframework.jdbc.core.JdbcTemplate(source);
        jdbc.execute("""
                CREATE TABLE campaign (
                    id BIGINT PRIMARY KEY, owner_id BIGINT, name VARCHAR(150), status VARCHAR(30),
                    visit_date DATE, review_due_date DATE, reapply_date DATE, version BIGINT
                )
                """);
        jdbc.execute("""
                INSERT INTO campaign VALUES
                    (1, 7, '합성 카페', 'SELECTED', NULL, DATE '2026-12-01', NULL, 0),
                    (2, 7, '합성 카페', 'SELECTED', NULL, DATE '2026-12-31', NULL, 0),
                    (3, 7, '합성 카페', 'SELECTED', DATE '2026-12-31', DATE '2027-01-01', NULL, 0),
                    (4, 7, '합성 카페', 'APPLIED', NULL, DATE '2026-12-01', NULL, 0),
                    (5, 8, '합성 카페', 'SELECTED', NULL, DATE '2026-12-01', NULL, 0),
                    (6, 7, '합성 디저트', 'SELECTED', NULL, DATE '2026-12-01', NULL, 0)
                """);
        var planner = mock(CampaignSearchPlanner.class);
        var request = new CampaignSearch.Query("선정 카페 리뷰 마감 2026-12-01 ~ 2026-12-31");
        var branch = new CampaignSearch.Branch("카페", Campaign.Status.SELECTED, CampaignSearch.DateField.REVIEW,
                java.time.LocalDate.of(2026, 12, 1), java.time.LocalDate.of(2026, 12, 31));
        when(planner.plan(request.query())).thenReturn(List.of(branch));
        var user = mock(com.aiworkscheduler.account.AccountPrincipal.class);
        when(user.id()).thenReturn(7L);
        var search = new CampaignSearch(source, planner);
        try {
            var result = search.search(user, request).getBody();
            assertNotNull(result);
            assertEquals("planned", result.mode());
            assertEquals(List.of(2L, 1L), result.matches().stream().map(match -> match.campaign().id()).toList());
            assertEquals(List.of(), result.failedBranches());
        } finally {
            search.shutdown();
        }
    }

    private static com.fasterxml.jackson.databind.JsonNode providerEnvelope(ObjectMapper json, String plan) {
        var response = json.createObjectNode().put("status", "completed");
        response.putArray("output").addObject().put("type", "message").putArray("content").addObject()
                .put("type", "output_text").put("text", plan);
        return response;
    }
}
