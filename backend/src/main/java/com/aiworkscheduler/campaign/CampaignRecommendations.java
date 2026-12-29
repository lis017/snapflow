package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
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
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.*;

@RestController
class CampaignRecommendations {
    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final int WINDOW_DAYS = 7;
    private static final int LIMIT = 6;
    private final JdbcClient jdbc;
    private final Clock clock;
    private final DiscoverCopy copy;
    private final ExecutorService catalog = boundedExecutor(6);
    private final ExecutorService wording = boundedExecutor(2);

    @Autowired
    CampaignRecommendations(JdbcClient jdbc, Clock clock, DiscoverCopy copy) {
        this.jdbc = jdbc;
        this.clock = clock;
        this.copy = copy;
    }

    private static ExecutorService boundedExecutor(int workers) {
        return new ThreadPoolExecutor(0, workers, 30, TimeUnit.SECONDS, new SynchronousQueue<>(),
                Thread.ofPlatform().daemon().name("discover-", 0).factory());
    }

    @PreDestroy
    void close() {
        catalog.shutdownNow();
        wording.shutdownNow();
    }

    enum Theme {
        ALL(null, null, 0, "먼저 챙길 일정", "앞으로 7일의 할 일을 날짜순으로 확인하세요."),
        REVIEW("review_due_date", "status IN ('SELECTED', 'VISITED')", 0, "리뷰 준비", "리뷰 마감이 가까운 일정부터 확인하세요."),
        VISIT("visit_date", "status = 'SELECTED'", 1, "방문 준비", "방문 예정일이 가까운 일정부터 확인하세요."),
        REAPPLY("reapply_date", "status = 'REVIEW_COMPLETED'", 2, "다시 지원", "재지원 가능일이 가까운 일정부터 확인하세요.");

        final String dateColumn;
        final String eligibility;
        final int tieOrder;
        final DiscoverCopy.Wording fallback;
        Theme(String dateColumn, String eligibility, int tieOrder, String title, String description) {
            this.dateColumn = dateColumn;
            this.eligibility = eligibility;
            this.tieOrder = tieOrder;
            this.fallback = new DiscoverCopy.Wording(title, description);
        }
    }

    record Item(long campaignId, String name, Theme theme, LocalDate date, long daysRemaining) {}
    record Result(LocalDate asOf, LocalDate through, long refreshAfterMs, List<Item> items,
                  String status, String title, String description) {}

    private record Plan(List<Theme> catalogSteps) {
        static Plan forTheme(Theme selected) {
            // The endpoint resolves the enum before any work runs. Each step maps to one fixed SQL capability.
            return new Plan(selected == Theme.ALL ? List.of(Theme.REVIEW, Theme.VISIT, Theme.REAPPLY) : List.of(selected));
        }
    }
    private record Finished<T>(T value, long at) {}

    @GetMapping("/api/campaigns/recommendations")
    ResponseEntity<Result> recommend(@AuthenticationPrincipal AccountPrincipal user,
                                     @RequestParam(defaultValue = "ALL") Theme theme) {
        var requestedAt = clock.instant();
        LocalDate today = ZonedDateTime.ofInstant(requestedAt, SEOUL).toLocalDate();
        LocalDate end = today.plusDays(WINDOW_DAYS - 1);
        var plan = Plan.forTheme(theme);
        long owner = user.id();
        long started = System.nanoTime();
        var stages = plan.catalogSteps().stream()
                .map(type -> start(catalog, () -> eligible(owner, type, today, end))).toList();
        var words = copy.enabled() ? start(wording, () -> copy.generate(theme)) : null;
        var results = stages.stream().map(stage -> finish(stage, started + TimeUnit.MILLISECONDS.toNanos(850))).toList();
        long completed = results.stream().filter(java.util.Objects::nonNull).count();
        var items = results.stream().filter(java.util.Objects::nonNull).flatMap(List::stream)
                .sorted(Comparator.comparing(Item::date)
                        .thenComparingInt(item -> item.theme().tieOrder).thenComparingLong(Item::campaignId))
                .limit(LIMIT).toList();
        var nextMidnight = today.plusDays(1).atStartOfDay(SEOUL).toInstant();
        long refreshAfterMs = Duration.between(requestedAt, nextMidnight).toMillis();
        var generated = finish(words, started + TimeUnit.MILLISECONDS.toNanos(650));
        var text = generated == null ? theme.fallback : generated;
        String status = completed == 0 ? "unavailable" : completed < stages.size() ? "partial" : "complete";
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new Result(today, end, refreshAfterMs, items, status, text.title(), text.description()));
    }

    private static <T> Future<Finished<T>> start(ExecutorService executor, Callable<T> task) {
        try {
            return executor.submit(() -> new Finished<>(task.call(), System.nanoTime()));
        } catch (RejectedExecutionException busy) {
            return null;
        }
    }

    private static <T> T finish(Future<Finished<T>> task, long deadline) {
        if (task == null) return null;
        try {
            var result = task.get(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
            return result.at() - deadline <= 0 ? result.value() : null;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            task.cancel(true);
        } catch (TimeoutException timeout) {
            task.cancel(true);
        } catch (ExecutionException failed) {
            return null;
        }
        return null;
    }

    List<Item> eligible(long owner, Theme theme, LocalDate from, LocalDate through) {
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
