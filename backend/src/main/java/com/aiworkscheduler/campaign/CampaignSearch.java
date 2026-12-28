package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.annotation.PreDestroy;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import javax.sql.DataSource;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

@RestController
class CampaignSearch {
    static final int MAX_BRANCHES = 4;
    static final int MAX_KEYWORD = 150;
    private static final int LIMIT = 25;
    private static final Pattern ALTERNATIVES = Pattern.compile("\\s*(?:또는|\\|)\\s*");

    enum DateField {
        VISIT("visit_date"), REVIEW("review_due_date"), REAPPLY("reapply_date");
        final String column;
        DateField(String column) { this.column = column; }
    }

    record Query(@NotBlank @Size(max = 240) String query) {}
    record Branch(String keyword, Campaign.Status status, DateField dateField, LocalDate from, LocalDate through) {
        boolean valid() {
            return (keyword == null || !keyword.isBlank() && keyword.length() <= MAX_KEYWORD)
                    && (keyword != null || status != null || from != null)
                    && (dateField == null && from == null && through == null
                        || dateField != null && from != null && through != null
                        && from.getYear() >= 1000 && through.getYear() <= 9999
                        && !through.isBefore(from) && through.toEpochDay() - from.toEpochDay() <= 366);
        }
    }
    record Match(Campaign campaign, List<Integer> matchedBranches) {}
    record Result(List<Match> matches, String mode, List<Branch> filters, List<Integer> failedBranches, boolean limited) {}

    private final JdbcClient jdbc;
    private final CampaignSearchPlanner planner;
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(4, 4, 0, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(16), Thread.ofPlatform().daemon().name("campaign-search-", 0).factory());

    CampaignSearch(DataSource dataSource, CampaignSearchPlanner planner) {
        var template = new JdbcTemplate(dataSource);
        template.setQueryTimeout(2);
        this.jdbc = JdbcClient.create(template);
        this.planner = planner;
    }

    @PreDestroy
    void shutdown() {
        executor.shutdownNow();
    }

    @PostMapping("/api/campaigns/search")
    ResponseEntity<Result> search(@AuthenticationPrincipal AccountPrincipal user, @Valid @RequestBody Query request) {
        var branches = planner.plan(request.query().strip());
        String mode = branches.isEmpty() ? "keyword" : "planned";
        if (branches.isEmpty()) branches = basicPlan(request.query().strip());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(execute(user.id(), branches, mode));
    }

    static List<Branch> basicPlan(String query) {
        var terms = ALTERNATIVES.splitAsStream(query).filter(term -> !term.isBlank()).distinct().toList();
        if (terms.isEmpty() || terms.size() > MAX_BRANCHES || terms.stream().anyMatch(term -> term.length() > MAX_KEYWORD)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return terms.stream().map(term -> new Branch(term, null, null, null, null)).toList();
    }

    Result execute(long owner, List<Branch> branches, String mode) {
        var futures = new ArrayList<Future<List<Campaign>>>();
        var failures = new ArrayList<Integer>();
        Map<Long, Match> matches = new HashMap<>();
        boolean limited = false;
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        try {
            for (var branch : branches) {
                try {
                    futures.add(executor.submit(() -> find(owner, branch)));
                } catch (RejectedExecutionException saturated) {
                    futures.add(null);
                }
            }
            for (int i = 0; i < futures.size(); i++) {
                var future = futures.get(i);
                if (future == null) {
                    failures.add(i + 1);
                    continue;
                }
                try {
                    var rows = future.get(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
                    limited |= rows.size() > LIMIT;
                    int branchNumber = i + 1;
                    rows.stream().limit(LIMIT).forEach(campaign -> matches.computeIfAbsent(campaign.id(),
                            id -> new Match(campaign, new ArrayList<>())).matchedBranches().add(branchNumber));
                } catch (ExecutionException | TimeoutException failed) {
                    failures.add(i + 1);
                }
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        } finally {
            futures.stream().filter(Objects::nonNull).filter(future -> !future.isDone()).forEach(future -> {
                future.cancel(true);
                if (future instanceof Runnable queued) executor.remove(queued);
            });
        }
        if (failures.size() == branches.size()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        var ordered = matches.values().stream()
                .sorted(Comparator.<Match>comparingInt(match -> match.matchedBranches().size()).reversed()
                        .thenComparing(Comparator.comparingLong((Match match) -> match.campaign().id()).reversed()))
                .limit(LIMIT).toList();
        return new Result(ordered, mode, branches, failures, limited || matches.size() > LIMIT);
    }

    List<Campaign> find(long owner, Branch branch) {
        // Column names come exclusively from DateField. All request input is bound as values.
        String keyword = branch.keyword() == null ? "" : " AND LOCATE(LOWER(:keyword), LOWER(name)) > 0";
        String status = branch.status() == null ? "" : " AND status = :status";
        String dates = branch.dateField() == null ? "" : " AND " + branch.dateField().column + " BETWEEN :from AND :through";
        var sql = jdbc.sql("SELECT " + CampaignStore.COLUMNS + " FROM campaign WHERE owner_id = :owner"
                + keyword + status + dates + " ORDER BY id DESC LIMIT :limit")
                .param("owner", owner).param("limit", LIMIT + 1);
        if (!keyword.isEmpty()) sql.param("keyword", branch.keyword());
        if (!status.isEmpty()) sql.param("status", branch.status().name());
        if (!dates.isEmpty()) sql.param("from", branch.from()).param("through", branch.through());
        return sql.query(CampaignStore.CAMPAIGN_ROW).list();
    }
}
