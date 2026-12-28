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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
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
    private static final Pattern ALTERNATIVES = Pattern.compile("\\s*(?:(?<![\\p{L}\\p{N}_])또는(?![\\p{L}\\p{N}_])|\\|)\\s*");

    enum DateField {
        VISIT("visit_date"), REVIEW("review_due_date"), REAPPLY("reapply_date");
        final String column;
        DateField(String column) { this.column = column; }
    }

    record Query(@NotBlank @Size(max = MAX_KEYWORD) String query) {}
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
        String query = request.query().strip();
        var fallback = basicPlan(query);
        var branches = planner.plan(query);
        boolean usable = !branches.isEmpty() && coversAlternatives(fallback, branches);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(execute(user.id(), usable ? branches : fallback, usable ? "planned" : "keyword"));
    }

    static boolean coversAlternatives(List<Branch> expected, List<Branch> proposed) {
        return coversAlternatives(expected, proposed, null);
    }

    static boolean coversAlternatives(List<Branch> expected, List<Branch> proposed, LocalDate reference) {
        if (expected.isEmpty() || expected.size() != proposed.size() || expected.size() > MAX_BRANCHES) return false;
        return matchAlternatives(expected, proposed, reference, 0, 0);
    }

    private static boolean matchAlternatives(List<Branch> expected, List<Branch> proposed,
                                             LocalDate reference, int term, int used) {
        if (term == expected.size()) return true;
        for (int i = 0; i < proposed.size(); i++) {
            int bit = 1 << i;
            if ((used & bit) != 0) continue;
            if (CampaignSearchPlanner.matchesTerm(proposed.get(i), expected.get(term).keyword(), reference)
                    && matchAlternatives(expected, proposed, reference, term + 1, used | bit)) return true;
        }
        return false;
    }

    private static List<String> explicitTerms(String query) {
        var uniqueTerms = new LinkedHashMap<String, String>();
        ALTERNATIVES.splitAsStream(query).map(String::strip).filter(term -> !term.isBlank())
                .forEachOrdered(term -> uniqueTerms.putIfAbsent(term.toLowerCase(Locale.ROOT), term));
        if (uniqueTerms.size() > MAX_BRANCHES) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return List.copyOf(uniqueTerms.values());
    }

    static List<Branch> basicPlan(String query) {
        return basicPlan(explicitTerms(query));
    }

    private static List<Branch> basicPlan(List<String> terms) {
        if (terms.isEmpty() || terms.stream().anyMatch(term -> term.length() > MAX_KEYWORD)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return terms.stream().map(term -> new Branch(term, null, null, null, null)).toList();
    }

    Result execute(long owner, List<Branch> branches, String mode) {
        var futures = new ArrayList<Future<List<Match>>>();
        var failures = new ArrayList<Integer>();
        Map<Long, Match> matches = new HashMap<>();
        boolean limited = false;
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        try {
            for (int i = 0; i < branches.size(); i++) {
                int selected = i;
                try {
                    futures.add(executor.submit(() -> find(owner, branches, selected)));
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
                    rows.stream().limit(LIMIT).forEach(match -> matches.putIfAbsent(match.campaign().id(), match));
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

    private static String condition(Branch branch, int index, Map<String, Object> params) {
        var clauses = new ArrayList<String>();
        if (branch.keyword() != null) {
            clauses.add("LOCATE(LOWER(:keyword" + index + "), LOWER(name)) > 0");
            params.put("keyword" + index, branch.keyword());
        }
        if (branch.status() != null) {
            clauses.add("status = :status" + index);
            params.put("status" + index, branch.status().name());
        }
        if (branch.dateField() != null) {
            clauses.add(branch.dateField().column + " BETWEEN :from" + index + " AND :through" + index);
            params.put("from" + index, branch.from());
            params.put("through" + index, branch.through());
        }
        return String.join(" AND ", clauses);
    }

    List<Match> find(long owner, List<Branch> branches, int selected) {
        Map<String, Object> params = new HashMap<>();
        params.put("owner", owner);
        params.put("limit", LIMIT + 1);
        var conditions = new ArrayList<String>();
        var bits = new ArrayList<String>();
        var scores = new ArrayList<String>();
        for (int i = 0; i < branches.size(); i++) {
            var match = condition(branches.get(i), i, params);
            conditions.add(match);
            bits.add("CASE WHEN " + match + " THEN " + (1 << i) + " ELSE 0 END");
            scores.add("CASE WHEN " + match + " THEN 1 ELSE 0 END");
        }
        // Apply the same rank before each branch limit, so one-filter rows cannot hide a multi-filter row.
        return jdbc.sql("SELECT " + CampaignStore.COLUMNS + ", " + String.join(" + ", bits)
                        + " AS matched_mask FROM campaign WHERE owner_id = :owner AND ("
                        + conditions.get(selected) + ") ORDER BY (" + String.join(" + ", scores)
                        + ") DESC, id DESC LIMIT :limit")
                .params(params).query((row, index) -> {
                    var matching = new ArrayList<Integer>();
                    int mask = row.getInt("matched_mask");
                    for (int i = 0; i < branches.size(); i++) {
                        if ((mask & (1 << i)) != 0) matching.add(i + 1);
                    }
                    return new Match(CampaignStore.CAMPAIGN_ROW.mapRow(row, index), List.copyOf(matching));
                }).list();
    }
}
