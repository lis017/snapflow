package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.temporal.ChronoUnit;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

@RestController
class CampaignRecommendations {
    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final int WINDOW_DAYS = 7;
    private static final int LIMIT = 6;
    private final JdbcClient jdbc;
    private final Clock clock;

    CampaignRecommendations(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    enum Theme {
        ALL(null, null, 0),
        REVIEW("review_due_date", "status IN ('SELECTED', 'VISITED')", 0),
        VISIT("visit_date", "status = 'SELECTED'", 1),
        REAPPLY("reapply_date", "status = 'REVIEW_COMPLETED'", 2);

        final String dateColumn;
        final String eligibility;
        final int tieOrder;
        Theme(String dateColumn, String eligibility, int tieOrder) {
            this.dateColumn = dateColumn;
            this.eligibility = eligibility;
            this.tieOrder = tieOrder;
        }
    }

    record Item(long campaignId, String name, Theme theme, LocalDate date, long daysRemaining) {}
    record Result(LocalDate asOf, LocalDate through, long refreshAfterMs, List<Item> items) {}

    @GetMapping("/api/campaigns/recommendations")
    ResponseEntity<Result> recommend(@AuthenticationPrincipal AccountPrincipal user,
                                     @RequestParam(defaultValue = "ALL") Theme theme) {
        var requestedAt = clock.instant();
        LocalDate today = ZonedDateTime.ofInstant(requestedAt, SEOUL).toLocalDate();
        LocalDate end = today.plusDays(WINDOW_DAYS - 1);
        List<Theme> active = theme == Theme.ALL
                ? Arrays.stream(Theme.values()).filter(type -> type != Theme.ALL).toList() : List.of(theme);
        var items = active.stream().flatMap(type -> eligible(user.id(), type, today, end).stream())
                .sorted(Comparator.comparing(Item::date)
                        .thenComparingInt(item -> item.theme().tieOrder).thenComparingLong(Item::campaignId))
                .limit(LIMIT).toList();
        var nextMidnight = today.plusDays(1).atStartOfDay(SEOUL).toInstant();
        long refreshAfterMs = Duration.between(requestedAt, nextMidnight).toMillis();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new Result(today, end, refreshAfterMs, items));
    }

    private List<Item> eligible(long owner, Theme theme, LocalDate from, LocalDate through) {
        // Each enum maps to an indexed date column and an explicit product eligibility rule.
        return jdbc.sql("SELECT id, name, " + theme.dateColumn + " AS action_date FROM campaign"
                        + " WHERE owner_id = :owner AND " + theme.eligibility
                        + " AND " + theme.dateColumn + " BETWEEN :from AND :through"
                        + " ORDER BY action_date, id LIMIT :limit")
                .param("owner", owner).param("from", from).param("through", through).param("limit", LIMIT)
                .query((row, index) -> {
                    LocalDate date = row.getObject("action_date", LocalDate.class);
                    return new Item(row.getLong("id"), row.getString("name"), theme, date, ChronoUnit.DAYS.between(from, date));
                }).list();
    }
}
