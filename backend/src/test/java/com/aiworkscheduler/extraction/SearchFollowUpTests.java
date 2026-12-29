package com.aiworkscheduler.extraction;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.net.URI;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class SearchFollowUpTests {
    private static final String PATH = "/api/campaigns/search-answer/follow-up";
    private static final Instant NOW = Instant.parse("2026-12-29T01:00:00Z");
    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final Clock CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);
    private static final LocalDate DATE = LocalDate.parse("2026-12-30");
    private static final ReservationSlots.Request REQUEST =
            new ReservationSlots.Request(new ReservationSlots.Place("합성 카페", "합성 주소"), DATE, 2, true);
    private ReservationSlots reservations;

    @AfterEach
    void close() {
        reservations.close();
    }

    @Test
    void providedEvidenceAndPlaceCanBeReadWithoutAnExternalProvider() throws Exception {
        MockMvc mvc = http(null);
        mvc.perform(post(PATH).contentType("application/json").content("""
                {"tool":"compare","arguments":{"criterion":"방문 조건","candidates":[
                    {"name":"후보 A","evidence":"평일 한정"},{"name":"후보 B","evidence":"주말 가능"}]}}
                """)).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.candidates[0].evidence").value("평일 한정"))
                .andExpect(jsonPath("$.candidates[1].evidence").value("주말 가능"));
        mvc.perform(post(PATH).contentType("application/json").content("""
                {"tool":"place","arguments":{"name":"합성 /?x=1# 카페","address":"합성 주소"}}
                """)).andExpect(status().isOk()).andExpect(jsonPath("$.mapUrl").value(
                org.hamcrest.Matchers.startsWith("https://map.naver.com/p/search/"))).andExpect(result -> {
                    var json = new com.fasterxml.jackson.databind.ObjectMapper().readTree(result.getResponse().getContentAsByteArray());
                    var uri = URI.create(json.path("mapUrl").asText());
                    assertEquals("map.naver.com", uri.getHost());
                    assertNull(uri.getQuery());
                    assertNull(uri.getFragment());
                    assertTrue(uri.getRawPath().contains("%2F%3F"));
                });
        mvc.perform(post(PATH).contentType("application/json").content(requestBody()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("unconfigured"))
                .andExpect(jsonPath("$.slots").isEmpty());
    }

    @Test
    void rejectedToolsAndArgumentsNeverReachTheProvider() throws Exception {
        MockMvc mvc = http(request -> { throw new AssertionError("Rejected input reached provider"); });
        for (String payload : List.of(
                """
                {"tool":"book","arguments":{"name":"합성 카페"}}
                """,
                """
                {"tool":"place","arguments":{"name":"합성 카페","address":"합성 주소","url":"https://example.test"}}
                """,
                """
                {"tool":"compare","arguments":{"criterion":"기준","candidates":[
                    {"name":"후보 A","evidence":"근거"},{"name":"후보 A","evidence":"중복"}]}}
                """,
                requestBody().replace("\"partySize\":2", "\"partySize\":2.3"),
                requestBody().replace("\"partySize\":2", "\"partySize\":21"),
                requestBody().replace("\"consent\":true", "\"consent\":\"true\""))) {
            mvc.perform(post(PATH).contentType("application/json").content(payload)).andExpect(status().isBadRequest());
        }
        mvc.perform(post(PATH).contentType("application/json").content(requestBody().replace("2026-12-30", "2026-12-28")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("invalid_date"));
        mvc.perform(post(PATH).contentType("application/json").content(requestBody().replace("true", "false")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("consent_required"));
    }

    @Test
    void matchingFreshPublicSlotsRespectPartyDateAndTimeZone() throws Exception {
        ZonedDateTime start = DATE.atTime(13, 0).atZone(SEOUL);
        assertEquals(REQUEST.date(), start.toLocalDate());
        MockMvc mvc = http(request -> {
            assertEquals(REQUEST, request);
            return new ReservationSlots.Snapshot(request, SEOUL, NOW.minusSeconds(10), List.of(
                    new ReservationSlots.Slot(start, NOW.plusSeconds(100), 2, 2, true),
                    new ReservationSlots.Slot(start, NOW.plusSeconds(40), 1, 4, true),
                    new ReservationSlots.Slot(start.plusHours(1), NOW.plusSeconds(60), 1, 4, false),
                    new ReservationSlots.Slot(start.plusHours(2), NOW.minusSeconds(1), 1, 4, true),
                    new ReservationSlots.Slot(start.plusHours(3), NOW.plusSeconds(60), 3, 4, true),
                    new ReservationSlots.Slot(start.plusDays(1), NOW.plusSeconds(60), 1, 4, true),
                    new ReservationSlots.Slot(start.withZoneSameInstant(ZoneOffset.UTC), NOW.plusSeconds(60), 1, 4, true)));
        });
        mvc.perform(post(PATH).contentType("application/json").content(requestBody()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("available"))
                .andExpect(jsonPath("$.zone").value("Asia/Seoul")).andExpect(jsonPath("$.slots.length()").value(1))
                .andExpect(result -> {
                    var json = new com.fasterxml.jackson.databind.ObjectMapper().readTree(result.getResponse().getContentAsByteArray());
                    assertEquals(NOW.plusSeconds(40), Instant.parse(json.path("slots").get(0).path("expiresAt").asText()));
                });
    }

    @Test
    void emptyExpiredAndFailedProviderResponsesAreDistinguishable() {
        assertProviderResult("no_slots", request -> new ReservationSlots.Snapshot(request, SEOUL, NOW, List.of()));
        assertProviderResult("unavailable", request -> new ReservationSlots.Snapshot(request, SEOUL, NOW.minusSeconds(60), List.of()));
        assertProviderResult("unavailable", request -> {
            throw new IllegalStateException("Fixture unavailable");
        });
        assertProviderResult("unavailable", request -> new ReservationSlots.Snapshot(
                new ReservationSlots.Request(new ReservationSlots.Place("다른 카페", "다른 주소"), DATE, 2, true),
                SEOUL, NOW, List.of()));
    }

    private void assertProviderResult(String status, ReservationSlots.Provider provider) {
        reservations = new ReservationSlots(CLOCK, provider);
        try {
            var result = reservations.lookup(REQUEST);
            assertEquals(status, result.status());
            assertTrue(result.slots().isEmpty());
        } finally {
            reservations.close();
        }
    }

    private MockMvc http(ReservationSlots.Provider provider) {
        reservations = new ReservationSlots(CLOCK, provider);
        return MockMvcBuilders.standaloneSetup(new SearchFollowUp(reservations)).build();
    }

    private String requestBody() {
        return """
                {"tool":"reservation","arguments":{"name":"합성 카페","address":"합성 주소",
                    "date":"2026-12-30","partySize":2,"consent":true}}
                """;
    }
}