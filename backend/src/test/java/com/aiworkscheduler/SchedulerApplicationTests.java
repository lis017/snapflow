package com.aiworkscheduler;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
class SchedulerApplicationTests {

    @Test
    void searchAnswerRequiresAnAccountAndIsDisabledByDefault() throws Exception {
        mvc.perform(get("/api/campaigns/search-answer/availability")).andExpect(status().isUnauthorized());
        var session = signUpAndLogin("search-answer@example.test");
        mvc.perform(get("/api/campaigns/search-answer/availability").session(session))
                .andExpect(status().isOk()).andExpect(jsonPath("$.enabled").value(false));
        mvc.perform(multipart("/api/campaigns/search-answer").session(session).param("question", "합성 질문")
                .param("consent", "true")).andExpect(status().isForbidden());
        mvc.perform(write(multipart("/api/campaigns/search-answer").param("question", "합성 질문")
                .param("consent", "true"), session)).andExpect(status().isServiceUnavailable());
    }


    private static final String PASSWORD = "test-passphrase-2026";

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired JdbcClient jdbc;
    @Autowired PlatformTransactionManager transactions;
    @Autowired MeterRegistry meters;

    @Test
    void staleCampaignEditCannotReplaceAnEarlierSave() throws Exception {
        var owner = signUpAndLogin("edit-version@example.test");
        var second = login("edit-version@example.test", PASSWORD);
        var original = "{\"name\":\"Shared edit\",\"status\":\"APPLIED\",\"visitDate\":\"2027-02-01\"}";
        var created = json.readTree(mvc.perform(write(post("/api/campaigns"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(original))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        var id = created.get("id").asLong();
        var stale = json.readTree(mvc.perform(get("/api/campaigns").session(second))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString()).get(0);
        var revision = "\"" + stale.path("version").asLong() + "\"";
        var firstEdit = "{\"name\":\"Shared edit\",\"status\":\"SELECTED\",\"visitDate\":\"2027-02-02\"}";
        var secondEdit = "{\"name\":\"Renamed from old tab\",\"status\":\"APPLIED\",\"visitDate\":\"2027-02-01\"}";
        mvc.perform(write(put("/api/campaigns/{id}", id), owner).header("If-Match", revision)
                .contentType(MediaType.APPLICATION_JSON).content(firstEdit)).andExpect(status().isOk());
        var result = mvc.perform(write(put("/api/campaigns/{id}", id), second).header("If-Match", revision)
                .contentType(MediaType.APPLICATION_JSON).content(secondEdit)).andReturn().getResponse();
        var stored = json.readTree(mvc.perform(get("/api/campaigns").session(owner)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString()).get(0);
        var auditCount = jdbc.sql("SELECT COUNT(*) FROM campaign_audit WHERE campaign_id = :id")
                .param("id", id).query(Integer.class).single();
        boolean baseline = Boolean.getBoolean("campaign.stale.baseline");
        assertEquals(baseline ? 200 : 412, result.getStatus());
        assertEquals(baseline ? "APPLIED" : "SELECTED", stored.get("status").asText());
        assertEquals(baseline ? "2027-02-01" : "2027-02-02", stored.get("visitDate").asText());
        assertEquals(baseline ? 3 : 2, auditCount);
        System.out.printf("STALE_EDIT_RESULT baseline=%s status=%d lostFields=%d auditEvents=%d%n",
                baseline, result.getStatus(), baseline ? 2 : 0, auditCount);
    }

    @Test
    void editTagDetectsLegacyWritesWithoutAVersionChange() throws Exception {
        var owner = signUpAndLogin("legacy-edit-tag@example.test");
        var input = """
                {"name":"Original","status":"SELECTED","visitDate":"2027-03-03"}
                """;
        var created = json.readTree(mvc.perform(write(post("/api/campaigns"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(input))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        long id = created.path("id").asLong();
        String originalTag = "\"" + created.path("editTag").asText() + "\"";
        mvc.perform(get("/api/campaigns/{id}", id).session(owner))
                .andExpect(header().string("ETag", originalTag));
        mvc.perform(get("/api/campaigns/page").session(owner))
                .andExpect(jsonPath("$.items[0].editTag").value(created.path("editTag").asText()));

        // The legacy UPDATE assigns the editable fields and does not touch version.
        jdbc.sql("UPDATE campaign SET name = :name WHERE id = :id")
                .param("name", "Renamed\nby legacy").param("id", id).update();
        mvc.perform(write(put("/api/campaigns/{id}", id), owner).header("If-Match", originalTag)
                .contentType(MediaType.APPLICATION_JSON).content(input))
                .andExpect(status().isPreconditionFailed());
        var readAfterRename = mvc.perform(get("/api/campaigns/{id}", id).session(owner))
                .andExpect(jsonPath("$.version").value(0))
                .andExpect(jsonPath("$.name").value("Renamed\nby legacy"))
                .andReturn().getResponse();
        String renamedTag = readAfterRename.getHeader("ETag");
        assertNotEquals(originalTag, renamedTag);

        jdbc.sql("UPDATE campaign SET visit_date = NULL WHERE id = :id").param("id", id).update();
        mvc.perform(write(put("/api/campaigns/{id}", id), owner).header("If-Match", renamedTag)
                .contentType(MediaType.APPLICATION_JSON).content(input))
                .andExpect(status().isPreconditionFailed());
        var latest = mvc.perform(get("/api/campaigns/{id}", id).session(owner))
                .andExpect(jsonPath("$.version").value(0)).andExpect(jsonPath("$.visitDate").isEmpty())
                .andReturn().getResponse();
        assertNotEquals(renamedTag, latest.getHeader("ETag"));
        mvc.perform(write(put("/api/campaigns/{id}", id), owner).header("If-Match", latest.getHeader("ETag"))
                .contentType(MediaType.APPLICATION_JSON).content(input))
                .andExpect(status().isOk()).andExpect(jsonPath("$.version").value(1));
    }

    @Test
    void sessionAndCsrfAreRequiredAndLogoutRevokesAccess() throws Exception {
        mvc.perform(get("/api/auth/me")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/campaigns")).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/campaigns/extract/availability")).andExpect(status().isUnauthorized());
        mvc.perform(write(multipart("/api/campaigns/extract").param("text", "synthetic"), new MockHttpSession()))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/auth/register").contentType(MediaType.APPLICATION_JSON)
                .content(registration("login@example.test"))).andExpect(status().isForbidden());

        MockHttpSession session = signUpAndLogin("login@example.test");

        mvc.perform(get("/api/auth/me").session(session))
                .andExpect(status().isOk()).andExpect(jsonPath("$.email").value("login@example.test"));
        mvc.perform(write(post("/api/auth/register"), new MockHttpSession())
                .contentType(MediaType.APPLICATION_JSON).content(registration("LOGIN@example.test")))
                .andExpect(status().isConflict());
        mvc.perform(post("/api/campaigns").session(session).contentType(MediaType.APPLICATION_JSON)
                .content("{\"name\":\"No CSRF\",\"status\":\"APPLIED\"}")).andExpect(status().isForbidden());
        mvc.perform(write(post("/api/auth/logout"), session)).andExpect(status().isNoContent());
        mvc.perform(get("/api/auth/me")).andExpect(status().isUnauthorized());
    }

    @Test
    void savesDatesAndStatusAndIsolatesEachUsersCampaigns() throws Exception {
        MockHttpSession owner = signUpAndLogin("owner@example.test");
        MockHttpSession other = signUpAndLogin("other@example.test");
        String initial = """
                {"name":"첫 체험단","status":"SELECTED","visitDate":"2026-12-31",
                 "reviewDueDate":"2027-01-02","reapplyDate":"2027-01-02"}
                """;
        String created = mvc.perform(write(post("/api/campaigns"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(initial))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.name").value("첫 체험단"))
                .andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).get("id").asLong();

        mvc.perform(get("/api/campaigns").session(other)).andExpect(status().isOk())
                .andExpect(content().json("[]"));
        mvc.perform(get("/api/campaigns/schedule").param("month", "2026-12").session(other))
                .andExpect(status().isOk()).andExpect(content().json("[]"));
        mvc.perform(write(put("/api/campaigns/{id}", id), other)
                .contentType(MediaType.APPLICATION_JSON).content(initial)).andExpect(status().isNotFound());

        mvc.perform(get("/api/campaigns/schedule").param("month", "2026-12").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1))
                .andExpect(jsonPath("$[0].type").value("VISIT"))
                .andExpect(jsonPath("$[0].date").value("2026-12-31"));
        mvc.perform(get("/api/campaigns/schedule").param("month", "2027-01").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(2))
                .andExpect(jsonPath("$[0].type").value("REVIEW"))
                .andExpect(jsonPath("$[1].type").value("REAPPLY"));

        String updated = """
                {"name":"수정한 체험단","status":"REVIEW_COMPLETED","reviewDueDate":"2027-02-01"}
                """;
        mvc.perform(write(put("/api/campaigns/{id}", id), owner)
                .contentType(MediaType.APPLICATION_JSON).content(updated))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("REVIEW_COMPLETED"));
        mvc.perform(write(put("/api/campaigns/{id}", id), owner)
                .contentType(MediaType.APPLICATION_JSON).content(updated)).andExpect(status().isOk());
        mvc.perform(get("/api/campaigns").session(owner)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].name").value("수정한 체험단"))
                .andExpect(jsonPath("$[0].visitDate").isEmpty());
        mvc.perform(get("/api/campaigns/schedule").param("month", "2027-01").session(owner))
                .andExpect(status().isOk()).andExpect(content().json("[]"));
        mvc.perform(get("/api/campaigns/schedule").param("month", "2027-02").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].date").value("2027-02-01"));

        mvc.perform(get("/api/campaigns/schedule").param("month", "2027-13").session(owner))
                .andExpect(status().isBadRequest());
        mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"name\":\" \",\"status\":\"APPLIED\"}")).andExpect(status().isBadRequest());
        mvc.perform(write(delete("/api/campaigns/{id}", id), other)).andExpect(status().isNotFound());
        mvc.perform(write(delete("/api/campaigns/{id}", id), owner)).andExpect(status().isNoContent());
        mvc.perform(get("/api/campaigns").session(owner)).andExpect(status().isOk()).andExpect(content().json("[]"));
    }

    @Test
    void registrationRetryKeepsOneCampaignAndReminderPerOwner() throws Exception {
        MockHttpSession owner = signUpAndLogin("idempotency-owner@example.test");
        MockHttpSession other = signUpAndLogin("idempotency-other@example.test");
        String key = java.util.UUID.randomUUID().toString();
        String campaign = """
                {"name":"예약 등록","status":"SELECTED","visitDate":"2099-12-31"}
                """;
        mvc.perform(write(put("/api/campaigns/email-reminders"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"enabled\":true}")).andExpect(status().isOk());

        String created = mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", key).content(campaign))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).get("id").asLong();
        mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", key).content(campaign))
                .andExpect(status().isCreated()).andExpect(content().json(created));
        mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", key).content(campaign.replace("예약 등록", "다른 등록")))
                .andExpect(status().isConflict());
        mvc.perform(write(post("/api/campaigns"), other).contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", key).content(campaign))
                .andExpect(status().isCreated());

        mvc.perform(get("/api/campaigns").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1));
        mvc.perform(get("/api/campaigns").session(other))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1));
        assertEquals(1L, reminderRows(id));
    }

    @Test
    void passwordChangeAndDeletionRevokeOtherSessionsAndDeleteReminderRows() throws Exception {
        String email = "lifecycle@example.test";
        String newPassword = "replacement-passphrase-2026";
        MockHttpSession original = signUpAndLogin(email);
        MockHttpSession beforePasswordChange = login(email, PASSWORD);
        mvc.perform(write(post("/api/auth/password"), original).contentType(MediaType.APPLICATION_JSON)
                .content("{\"currentPassword\":\"incorrect\",\"newPassword\":\"" + newPassword + "\"}"))
                .andExpect(status().isForbidden());
        mvc.perform(write(post("/api/auth/password"), original).contentType(MediaType.APPLICATION_JSON)
                .content("{\"currentPassword\":\"" + PASSWORD + "\",\"newPassword\":\"" + newPassword + "\"}"))
                .andExpect(status().isNoContent());
        mvc.perform(get("/api/auth/me").session(beforePasswordChange)).andExpect(status().isUnauthorized());

        MockHttpSession fresh = login(email, newPassword);
        MockHttpSession beforeDelete = login(email, newPassword);
        mvc.perform(write(put("/api/campaigns/email-reminders"), fresh).contentType(MediaType.APPLICATION_JSON)
                .content("{\"enabled\":true}")).andExpect(status().isOk());
        String created = mvc.perform(write(post("/api/campaigns"), fresh).contentType(MediaType.APPLICATION_JSON)
                .content("{\"name\":\"삭제 테스트\",\"status\":\"SELECTED\",\"visitDate\":\"2099-12-31\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).get("id").asLong();
        assertEquals(1L, reminderRows(id));
        mvc.perform(write(delete("/api/auth/me"), fresh).contentType(MediaType.APPLICATION_JSON)
                .content("{\"currentPassword\":\"" + newPassword + "\"}")).andExpect(status().isNoContent());
        assertEquals(0L, reminderRows(id));

        MockHttpSession replacement = signUpAndLogin(email);
        mvc.perform(get("/api/campaigns").session(beforeDelete)).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/campaigns").session(replacement)).andExpect(status().isOk()).andExpect(content().json("[]"));
    }

    @Test
    void statisticsUsesSeoulMonthAndKeepsUnknownDatesOutOfMonthlyCount() throws Exception {
        String email = "stats-boundary@example.test";
        MockHttpSession owner = signUpAndLogin(email);
        var boundary = java.time.Instant.parse("2026-12-31T15:00:00Z");
        insertStatisticsFixture(email, "월 경계 전", "APPLIED", boundary.minusSeconds(1).getEpochSecond());
        insertStatisticsFixture(email, "월 경계 후", "SELECTED", boundary.getEpochSecond());
        insertStatisticsFixture(email, "등록일 미기록", "VISITED", null);
        mvc.perform(get("/api/campaigns/statistics").param("month", "2027-01").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.monthlyRegistered").value(1))
                .andExpect(jsonPath("$.unknownRegistration").value(1))
                .andExpect(jsonPath("$.statusCounts.APPLIED").value(1))
                .andExpect(jsonPath("$.statusCounts.SELECTED").value(1))
                .andExpect(jsonPath("$.statusCounts.VISITED").value(1))
                .andExpect(jsonPath("$.statusCounts.REVIEW_COMPLETED").value(0));
    }

    @Test
    void searchesOnlyOwnedCampaignsAndDeduplicatesOverlappingFilters() throws Exception {
        var owner = signUpAndLogin("search-owner@example.test");
        var other = signUpAndLogin("search-other@example.test");
        for (String name : java.util.List.of("카페 디저트", "카페 방문", "무관한 일정")) {
            mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                    .content(json.createObjectNode().put("name", name).put("status", "APPLIED").toString()))
                    .andExpect(status().isCreated());
        }
        mvc.perform(write(post("/api/campaigns"), other).contentType(MediaType.APPLICATION_JSON)
                .content("{\"name\":\"카페 다른 계정\",\"status\":\"SELECTED\"}")).andExpect(status().isCreated());

        mvc.perform(write(post("/api/campaigns/search"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"query\":\"카페 또는 디저트\"}"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.mode").value("keyword"))
                .andExpect(jsonPath("$.matches.length()").value(2))
                .andExpect(jsonPath("$.matches[0].campaign.name").value("카페 디저트"))
                .andExpect(jsonPath("$.matches[0].matchedBranches.length()").value(2))
                .andExpect(jsonPath("$.matches[1].campaign.name").value("카페 방문"));
        mvc.perform(write(post("/api/campaigns/search"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"query\":\"없는 키워드\"}")).andExpect(status().isOk())
                .andExpect(jsonPath("$.matches.length()").value(0));
        mvc.perform(write(post("/api/campaigns/search"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"query\":\"가|나|다|라|마\"}")).andExpect(status().isBadRequest());
        for (int index = 0; index < 26; index++) {
            for (String term : java.util.List.of("카페", "디저트")) {
                mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                        .content(json.createObjectNode().put("name", term + " 최근 " + index).put("status", "APPLIED").toString()))
                        .andExpect(status().isCreated());
            }
        }
        mvc.perform(write(post("/api/campaigns/search"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"query\":\"카페 또는 디저트\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.limited").value(true))
                .andExpect(jsonPath("$.matches.length()").value(25))
                .andExpect(jsonPath("$.matches[0].campaign.name").value("카페 디저트"))
                .andExpect(jsonPath("$.matches[0].matchedBranches.length()").value(2));
        mvc.perform(write(post("/api/campaigns/search"), new MockHttpSession())
                .contentType(MediaType.APPLICATION_JSON).content("{\"query\":\"카페\"}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void comparesOnlyExplicitOfferFactsWithoutCreatingCampaigns() throws Exception {
        var owner = signUpAndLogin("offer-compare@example.test");
        var fixture = java.nio.file.Files.readString(java.nio.file.Path.of(
                "..", "frontend", "scripts", "fixtures", "offer-comparison.json"));
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(fixture))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.offers[0].costWon.value").value(12000))
                .andExpect(jsonPath("$.offers[0].costWon.evidence[0].quote").value("본인 부담금: 12,000원"))
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31"))
                .andExpect(jsonPath("$.offers[0].requirement.value").value("사진 리뷰 1건"))
                .andExpect(jsonPath("$.offers[1].costWon.state").value("CONFLICT"))
                .andExpect(jsonPath("$.offers[1].costWon.value").isEmpty())
                .andExpect(jsonPath("$.offers[1].deadline.state").value("MISSING"))
                .andExpect(jsonPath("$.offers[1].requirement.state").value("MISSING"));

        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content("{\"offers\":[]}"))
                .andExpect(status().isBadRequest());
        for (String blank : java.util.List.of("\u00a0", "\u200B", "\uFEFF", "\u034F", "\u2800", "\u3164")) {
            var blankRequirement = fixture.replace("사진 리뷰 1건", blank);
            mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                    .contentType(MediaType.APPLICATION_JSON).content(blankRequirement))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.offers[0].requirement.state").value("MISSING"));
        }

        var timedConflict = fixture.replace("2026-12-31",
                "2026-12-31 09:00\\n신청 마감일: 2026-12-31 18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(timedConflict))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("CONFLICT"))
                .andExpect(jsonPath("$.offers[0].deadline.evidence.length()").value(2));

        var timed = fixture.replace("2026-12-31", "2026-12-31 18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(timed))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));

        var mixedDeadline = fixture.replace("2026-12-31", "2026-12-31\\n신청 마감일: ???");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(mixedDeadline))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("REVIEW"));

        var invisibleLabel = fixture.replace("12,000원", "12,000원\\n\u200B본인 부담금\uFEFF: 5,000원");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(invisibleLabel))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].costWon.state").value("CONFLICT"))
                .andExpect(jsonPath("$.offers[0].costWon.evidence.length()").value(2));

        var splitAmount = fixture.replace("12,000원", "12\u2800000원");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(splitAmount))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].costWon.state").value("MISSING"));
        var continuedDate = fixture.replace("2026-12-31", "2026-12-31\\n신청 마감일:\\n2027-01-05");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(continuedDate))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("REVIEW"));
        var offsetFixture = fixture.replace("본인 부담금", "😀\\n본인 부담금");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(offsetFixture))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].costWon.evidence[0].start").value(3))
                .andExpect(jsonPath("$.offers[0].costWon.evidence[0].end").value(3 + "본인 부담금: 12,000원".length()));

        var bulleted = fixture.replace("12,000원", "12,000원\\n•본인 부담금: 5,000원");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(bulleted))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].costWon.state").value("CONFLICT"));
        var quotedRequirement = fixture.replace("사진 리뷰 1건", "사진 1\u200B0장");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(quotedRequirement))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].requirement.value").value("사진 1\u200B0장"));

        for (String alternative : java.util.List.of("신청 마감일 2027-01-05",
                "신청 마감일\\n2027-01-05", "신청 마감일\u200B2027-01-05")) {
            var unsupportedLine = fixture.replace("2026-12-31", "2026-12-31\\n" + alternative);
            mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                    .contentType(MediaType.APPLICATION_JSON).content(unsupportedLine))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.offers[0].deadline.state").value("REVIEW"));
        }

        for (String continuation : java.util.List.of("※ 신청 마감일: 2027-01-05", "오후 6시")) {
            var unclear = fixture.replace("2026-12-31", "2026-12-31\\n" + continuation);
            mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                    .contentType(MediaType.APPLICATION_JSON).content(unclear))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.offers[0].deadline.state")
                            .value(continuation.startsWith("※") ? "CONFLICT" : "MISSING"));
        }
        var continuedTime = fixture.replace("2026-12-31", "2026-12-31\\n18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(continuedTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));
        var prose = fixture.replace("2026-12-31", "2026-12-31\\n신청 마감일 변경 시 별도 안내드립니다.");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(prose))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("REVIEW"));

        var formatted = fixture.replace("12,000원", "12,000원\\n**본인 부담금**: 5,000원");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(formatted))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].costWon.state").value("CONFLICT"));
        var requirementReview = fixture.replace("사진 리뷰 1건", "사진 리뷰 1건\\n리뷰 조건 영상 1건");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(requirementReview))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].requirement.state").value("REVIEW"));
        var fullwidthTime = fixture.replace("2026-12-31", "2026-12-31\\n18：00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(fullwidthTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));

        for (String alternative : java.util.List.of("리뷰 조건: 사진 1건 / 본인 부담금: 5,000원",
                "혜택 안내 / 자부담: 5,000원")) {
            var embeddedCost = fixture.replace("12,000원", "12,000원\\n" + alternative);
            mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                    .contentType(MediaType.APPLICATION_JSON).content(embeddedCost))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.offers[0].costWon.state").value("REVIEW"));
        }
        for (String time : java.util.List.of("(18:00까지)", "(목) 18:00까지")) {
            var unclearTime = fixture.replace("2026-12-31", "2026-12-31\\n" + time);
            mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                    .contentType(MediaType.APPLICATION_JSON).content(unclearTime))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.offers[0].deadline.state").value("MISSING"))
                    .andExpect(jsonPath("$.offers[0].deadline.evidence[0].quote").value(
                            "신청 마감일: 2026-12-31\n" + time));
        }

        var unrelatedTime = fixture.replace("2026-12-31", "2026-12-31\\n방문 시간: 18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(unrelatedTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31"));
        var indentedContinuation = fixture.replace("2026-12-31", "2026-12-31\\n   \\n18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(indentedContinuation))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));

        var explicitTimeLabel = fixture.replace("2026-12-31", "2026-12-31\\n마감 시간: 18:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(explicitTimeLabel))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));
        var unrelatedBareTime = fixture.replace("2026-12-31", "2026-12-31 18:00\\n19:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(unrelatedBareTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.value").value("2026-12-31 18:00"));

        var conflictingExplicitTime = fixture.replace("2026-12-31", "2026-12-31 18:00\\n마감 시간: 19:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(conflictingExplicitTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("CONFLICT"))
                .andExpect(jsonPath("$.offers[0].deadline.evidence[1].quote")
                        .value("신청 마감일: 2026-12-31 18:00\n마감 시간: 19:00"));

        var invalidExplicitTime = fixture.replace("2026-12-31", "2026-12-31\\n마감 시간: 미정");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(invalidExplicitTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("MISSING"))
                .andExpect(jsonPath("$.offers[0].deadline.evidence[0].quote")
                        .value("신청 마감일: 2026-12-31\n마감 시간: 미정"));

        var twoTimeLabels = fixture.replace("2026-12-31", "2026-12-31\\n마감 시간: 18:00\\n마감 시간: 17:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(twoTimeLabels))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("CONFLICT"));

        var detachedTime = fixture.replace("2026-12-31", "2026-12-31\\n방문 안내\\n마감 시간: 17:00");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(detachedTime))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].deadline.state").value("REVIEW"))
                .andExpect(jsonPath("$.offers[0].deadline.evidence[1].quote").value("마감 시간: 17:00"));

        var copiedNestedLabel = fixture.replace("사진 리뷰 1건", "사진 리뷰 1건 / 본인 부\u200B담금: 5,000원");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(copiedNestedLabel))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].requirement.state").value("MISSING"))
                .andExpect(jsonPath("$.offers[0].costWon.state").value("REVIEW"));

        var separated = fixture.replace("사진 리뷰 1건", "사진 리뷰 1건\u2028리뷰 조건: 사진 3장");
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(separated))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].requirement.state").value("CONFLICT"))
                .andExpect(jsonPath("$.offers[0].requirement.evidence.length()").value(2));

        var longRequirement = fixture.replace("사진 리뷰 1건", "사진 리뷰 1건" + "합".repeat(170));
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(longRequirement))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.offers[0].requirement.value").value("사진 리뷰 1건" + "합".repeat(170)));
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(fixture + " ".repeat(65_536)))
                .andExpect(status().isPayloadTooLarge());
        mvc.perform(write(post("/api/campaigns/offer-comparison"), owner)
                .contentType(MediaType.APPLICATION_JSON).content(fixture + " {}"))
                .andExpect(status().isBadRequest());
        mvc.perform(write(post("/api/campaigns/offer-comparison"), new MockHttpSession())
                .contentType(MediaType.APPLICATION_JSON).content(fixture))
                .andExpect(status().isUnauthorized());
        mvc.perform(get("/api/campaigns").session(owner)).andExpect(status().isOk())
                .andExpect(content().json("[]"));
    }

    @Test
    void campaignPagesStayInAccountAndSkipNewRowsAfterTheCursor() throws Exception {
        MockHttpSession owner = signUpAndLogin("page-owner@example.test");
        MockHttpSession other = signUpAndLogin("page-other@example.test");
        String input = "{\"name\":\"fixture\",\"status\":\"APPLIED\"}";
        for (String name : java.util.List.of("oldest", "middle", "latest")) {
            mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                    .content(input.replace("fixture", name))).andExpect(status().isCreated());
        }
        mvc.perform(write(post("/api/campaigns"), other).contentType(MediaType.APPLICATION_JSON)
                .content(input.replace("fixture", "other owner"))).andExpect(status().isCreated());

        mvc.perform(get("/api/campaigns/page")).andExpect(status().isUnauthorized());
        String first = mvc.perform(get("/api/campaigns/page").param("limit", "2").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items.length()").value(2))
                .andExpect(jsonPath("$.items[0].name").value("latest"))
                .andExpect(jsonPath("$.items[1].name").value("middle"))
                .andExpect(jsonPath("$.nextBefore").isNumber()).andReturn().getResponse().getContentAsString();
        String before = new com.fasterxml.jackson.databind.ObjectMapper().readTree(first).path("nextBefore").asText();
        mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .content(input.replace("fixture", "newest"))).andExpect(status().isCreated());

        mvc.perform(get("/api/campaigns/page").param("before", before).param("limit", "2").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items.length()").value(1))
                .andExpect(jsonPath("$.items[0].name").value("oldest"))
                .andExpect(jsonPath("$.nextBefore").doesNotExist());
        mvc.perform(get("/api/campaigns/page").param("before", before).session(other))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items.length()").value(0));
        mvc.perform(get("/api/campaigns/page").param("before", "0").session(owner)).andExpect(status().isBadRequest());
        mvc.perform(get("/api/campaigns/page").param("limit", "101").session(owner)).andExpect(status().isBadRequest());
    }

    @Test
    void auditLifecycleCanBeReconstructedAfterDeletion() throws Exception {
        MockHttpSession owner = signUpAndLogin("audit-owner@example.test");
        MockHttpSession other = signUpAndLogin("audit-other@example.test");
        String key = "00000000-0000-0000-0000-000000000341";
        String original = "{\"name\":\"audit-canary-title\",\"status\":\"APPLIED\"}";
        String updated = original.replace("APPLIED", "SELECTED");
        String created = mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                        .header("Idempotency-Key", key).content(original))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).path("id").asLong();
        mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", key).content(original))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(id));
        mvc.perform(write(put("/api/campaigns/{id}", id), other).contentType(MediaType.APPLICATION_JSON).content(updated))
                .andExpect(status().isNotFound());
        for (int replay = 0; replay < 2; replay++) {
            mvc.perform(write(put("/api/campaigns/{id}", id), owner).contentType(MediaType.APPLICATION_JSON).content(updated))
                    .andExpect(status().isOk());
        }
        mvc.perform(write(delete("/api/campaigns/{id}", id), owner)).andExpect(status().isNoContent());
        mvc.perform(get("/api/campaigns").session(owner)).andExpect(content().json("[]"));

        boolean baseline = Boolean.getBoolean("campaign.audit.baseline");
        var request = mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)).session(owner));
        if (baseline) {
            request.andExpect(status().isMethodNotAllowed());
            System.out.println("AUDIT_RESULT {\"mode\":\"baseline\",\"expected\":3,\"reconstructable\":0,\"lookupStatus\":405}");
            return;
        }
        request.andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(3))
                .andExpect(jsonPath("$[0].action").value("DELETED")).andExpect(jsonPath("$[0].beforeStatus").value("SELECTED"))
                .andExpect(jsonPath("$[1].action").value("STATUS_CHANGED")).andExpect(jsonPath("$[1].beforeStatus").value("APPLIED"))
                .andExpect(jsonPath("$[1].afterStatus").value("SELECTED")).andExpect(jsonPath("$[2].action").value("CREATED"))
                .andExpect(jsonPath("$[2].afterStatus").value("APPLIED"))
                .andExpect(content().string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("audit-canary-title"))));
        mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)).session(other))
                .andExpect(status().isOk()).andExpect(content().json("[]"));
        mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)))
                .andExpect(status().isUnauthorized());
        mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)).param("limit", "1").session(owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1));
        mvc.perform(write(delete("/api/auth/me"), owner).contentType(MediaType.APPLICATION_JSON)
                .content("{\"currentPassword\":\"" + PASSWORD + "\"}")).andExpect(status().isNoContent());
        assertEquals(0, jdbc.sql("SELECT COUNT(*) FROM campaign_audit WHERE campaign_id = :id").param("id", id)
                .query(Integer.class).single());
        System.out.println("AUDIT_RESULT {\"mode\":\"atomic\",\"expected\":3,\"reconstructable\":3,"
                + "\"lookupStatus\":200,\"extraReplayEvents\":0,\"visibleToOtherAccount\":0,\"remainingAfterAccountDeletion\":0}");
    }

    @Test
    void auditWriteFailureRollsBackTheCampaignChange() throws Exception {
        MockHttpSession owner = signUpAndLogin("audit-rollback@example.test");
        String original = "{\"name\":\"audit-fixture\",\"status\":\"APPLIED\"}";
        String updated = original.replace("APPLIED", "VISITED");
        String created = mvc.perform(write(post("/api/campaigns"), owner).contentType(MediaType.APPLICATION_JSON)
                        .content(original)).andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).path("id").asLong();
        jdbc.sql("ALTER TABLE campaign_audit ADD CONSTRAINT audit_test_failure CHECK (campaign_id <> "
                + id + " OR action <> 'STATUS_CHANGED')").update();
        try {
            var rejected = org.junit.jupiter.api.Assertions.assertThrows(jakarta.servlet.ServletException.class,
                    () -> mvc.perform(write(put("/api/campaigns/{id}", id), owner)
                            .contentType(MediaType.APPLICATION_JSON).content(updated)));
            org.assertj.core.api.Assertions.assertThat(rejected.getCause())
                    .isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
            mvc.perform(get("/api/campaigns").session(owner)).andExpect(jsonPath("$[0].status").value("APPLIED"));
            mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)).session(owner))
                    .andExpect(jsonPath("$.length()").value(1));
        } finally {
            jdbc.sql("ALTER TABLE campaign_audit DROP CONSTRAINT audit_test_failure").update();
        }
        mvc.perform(write(put("/api/campaigns/{id}", id), owner).contentType(MediaType.APPLICATION_JSON).content(updated))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("VISITED"));
        mvc.perform(get("/api/campaigns/audit").param("campaign", Long.toString(id)).session(owner))
                .andExpect(jsonPath("$.length()").value(2)).andExpect(jsonPath("$[0].action").value("STATUS_CHANGED"));
        System.out.println("AUDIT_RESULT {\"mode\":\"rollback\",\"injectedAuditWriteFailures\":1,"
                + "\"campaignTransitionRolledBack\":1,\"auditRowsFromFailedWrite\":0,\"newTransitionsAfterRetry\":1}");
    }

    @Test
    void draftConfirmationCountsACommittedRegistrationOnlyOnce() throws Exception {
        var owner = signUpAndLogin("draft-confirmation@example.test");
        var registrationKey = UUID.randomUUID().toString();
        String input = """
                {"name":"synthetic draft","status":"APPLIED","reviewDueDate":"2027-02-02","reapplyDate":"2027-02-05"}
                """;
        String header = "X-SnapFlow-Draft-Review";
        String metric = "snapflow.extraction.confirmations";
        double before = draftConfirmations(metric);

        var result = new TransactionTemplate(transactions).execute(status -> {
            try {
                var response = mvc.perform(write(post("/api/campaigns"), owner)
                        .header("Idempotency-Key", registrationKey).header(header, "v1.KKRCF")
                        .contentType(MediaType.APPLICATION_JSON).content(input))
                        .andExpect(status().isCreated()).andReturn().getResponse();
                assertEquals(before, draftConfirmations(metric));
                status.setRollbackOnly();
                return response.getStatus();
            } catch (Exception e) {
                throw new AssertionError("Could not exercise registration inside a rollback", e);
            }
        });
        assertEquals(201, result);
        assertEquals(before, draftConfirmations(metric));
        mvc.perform(get("/api/campaigns").session(owner)).andExpect(content().json("[]"));

        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(write(post("/api/campaigns"), owner)
                    .header("Idempotency-Key", registrationKey).header(header, "v1.KKRCF")
                    .contentType(MediaType.APPLICATION_JSON).content(input)).andExpect(status().isCreated());
            assertEquals(before + 1, draftConfirmations(metric));
        }
        mvc.perform(write(post("/api/campaigns"), owner)
                .header("Idempotency-Key", registrationKey).header(header, "v1.KKRCF")
                .contentType(MediaType.APPLICATION_JSON).content(input.replace("synthetic draft", "changed payload")))
                .andExpect(status().isConflict());

        mvc.perform(write(post("/api/campaigns"), owner)
                .header("Idempotency-Key", UUID.randomUUID().toString())
                .header(header, "v1.KKRCF", "v1.KKKKA")
                .contentType(MediaType.APPLICATION_JSON).content(input)).andExpect(status().isCreated());
        mvc.perform(write(post("/api/campaigns"), owner).header(header, "v1.KKRCF")
                .contentType(MediaType.APPLICATION_JSON).content(input)).andExpect(status().isCreated());
        assertEquals(before + 1, draftConfirmations(metric));
    }

    private double draftConfirmations(String name) {
        return meters.find(name).counters().stream().mapToDouble(Counter::count).sum();
    }


    private long reminderRows(long campaignId) {
        return jdbc.sql("SELECT COUNT(*) FROM email_reminder WHERE campaign_id = :id")
                .param("id", campaignId).query(Long.class).single();
    }

    private void insertStatisticsFixture(String email, String name, String status, Long registered) {
        jdbc.sql("""
                INSERT INTO campaign (owner_id, name, status, registered_at)
                VALUES ((SELECT id FROM app_user WHERE email = :email), :name, :status, :registered)
                """).param("email", email).param("name", name).param("status", status)
                .param("registered", registered, java.sql.Types.BIGINT).update();
    }

    private MockHttpSession login(String email, String password) throws Exception {
        return (MockHttpSession) mvc.perform(write(post("/api/auth/login"), new MockHttpSession())
                .param("email", email).param("password", password))
                .andExpect(status().isNoContent()).andReturn().getRequest().getSession(false);
    }

    @Test
    void blogDraftDefaultsToDisabledForASavedCampaign() throws Exception {
        var session = signUpAndLogin("blog-default@example.test");
        var created = mvc.perform(write(post("/api/campaigns"), session).contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"synthetic campaign\",\"status\":\"SELECTED\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        long id = json.readTree(created).path("id").asLong();
        mvc.perform(get("/api/campaigns/blog-draft/availability").session(session))
                .andExpect(status().isOk()).andExpect(jsonPath("$.enabled").value(false));
        mvc.perform(write(post("/api/campaigns/" + id + "/blog-draft"), session)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"styleExample\":\"synthetic style\",\"visitNotes\":\"synthetic observation\"}"))
                .andExpect(status().isServiceUnavailable());
    }

    private MockHttpSession signUpAndLogin(String email) throws Exception {
        var session = new MockHttpSession();
        mvc.perform(write(post("/api/auth/register"), session)
                .contentType(MediaType.APPLICATION_JSON).content(registration(email)))
                .andExpect(status().isCreated());
        mvc.perform(write(post("/api/auth/login"), session)
                .param("email", email).param("password", "wrong-password"))
                .andExpect(status().isUnauthorized());
        return (MockHttpSession) mvc.perform(write(post("/api/auth/login"), session)
                .param("email", email).param("password", PASSWORD))
                .andExpect(status().isNoContent()).andReturn().getRequest().getSession(false);
    }

    private MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session) throws Exception {
        String result = mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();
        JsonNode token = json.readTree(result);
        return request.session(session)
                .header(token.get("headerName").asText(), token.get("token").asText());
    }

    private String registration(String email) throws Exception {
        return json.writeValueAsString(java.util.Map.of("email", email, "password", PASSWORD));
    }
}
