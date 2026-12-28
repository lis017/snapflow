package com.aiworkscheduler.campaign;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import javax.sql.DataSource;
import java.time.Clock;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class CampaignSearchTests {
    @Test
    void partialFailuresKeepSuccessfulBranchesAndAllFailuresReturnUnavailable() {
        var search = spy(new CampaignSearch(mock(DataSource.class), mock(CampaignSearchPlanner.class)));
        var branches = CampaignSearch.basicPlan("카페 또는 디저트");
        var match = new Campaign(10, "카페", Campaign.Status.SELECTED, null, null, null, 0);
        doReturn(List.of(match)).when(search).find(7, branches.getFirst());
        doThrow(new IllegalStateException("fixture")).when(search).find(7, branches.getLast());
        try {
            var result = search.execute(7, branches, "keyword");
            assertEquals(List.of(new CampaignSearch.Match(match, List.of(1))), result.matches());
            assertEquals(List.of(2), result.failedBranches());
            doThrow(new IllegalStateException("fixture")).when(search).find(7, branches.getFirst());
            var exception = assertThrows(ResponseStatusException.class, () -> search.execute(7, branches, "keyword"));
            assertEquals(HttpStatus.SERVICE_UNAVAILABLE, exception.getStatusCode());
        } finally {
            search.shutdown();
        }
    }

    @Test
    void planParserRejectsUnboundedAndUnknownFilters() throws Exception {
        var json = new ObjectMapper().findAndRegisterModules();
        var planner = new CampaignSearchPlanner(json, Clock.systemUTC(), false, "", "fixture");
        String plan = """
                {"branches":[{"keyword":"카페","status":"SELECTED","dateField":"REVIEW","from":"2026-12-01","through":"2026-12-31"}]}
                """;
        var branches = planner.parse(providerEnvelope(json, plan));
        assertEquals(1, branches.size());
        assertEquals(CampaignSearch.DateField.REVIEW, branches.getFirst().dateField());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("2026-12-31", "2029-12-31"))).isEmpty());
        assertTrue(planner.parse(providerEnvelope(json, plan.replace("\"keyword\"", "\"sql\""))).isEmpty());
        assertThrows(ResponseStatusException.class, () -> CampaignSearch.basicPlan("가|나|다|라|마"));
    }

    private static com.fasterxml.jackson.databind.JsonNode providerEnvelope(ObjectMapper json, String plan) {
        var response = json.createObjectNode().put("status", "completed");
        response.putArray("output").addObject().put("type", "message").putArray("content").addObject()
                .put("type", "output_text").put("text", plan);
        return response;
    }
}
