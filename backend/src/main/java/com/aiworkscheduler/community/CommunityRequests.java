package com.aiworkscheduler.community;

import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

@RestController
@RequestMapping("/api/community/requests")
class CommunityRequests {
    private static final int PAGE_SIZE = 20;

    private final JdbcClient database;
    private final Set<Long> operatorIds;
    private final Set<Long> pilotIds;

    CommunityRequests(JdbcClient database,
                      @Value("${SNAPFLOW_COMMUNITY_OPERATOR_IDS:}") String operators,
                      @Value("${SNAPFLOW_COMMUNITY_PILOT_IDS:}") String pilots) {
        this.database = database;
        this.operatorIds = accountIds(operators);
        this.pilotIds = accountIds(pilots);
    }

    @GetMapping
    Page list(@RequestParam(required = false) @Positive Long before) {
        var query = before == null
                ? database.sql("""
                        SELECT id, title, body, origin, created_at FROM community_request
                        ORDER BY id DESC LIMIT :limit
                        """)
                : database.sql("""
                        SELECT id, title, body, origin, created_at FROM community_request
                        WHERE id < :before ORDER BY id DESC LIMIT :limit
                        """).param("before", before);
        var entries = query.param("limit", PAGE_SIZE + 1)
                .query((row, index) -> new Entry(row.getLong("id"), row.getString("title"),
                        row.getString("body"), Origin.valueOf(row.getString("origin")),
                        row.getTimestamp("created_at").toInstant()))
                .list();
        if (entries.size() <= PAGE_SIZE) return new Page(entries, null);
        return new Page(entries.subList(0, PAGE_SIZE), entries.get(PAGE_SIZE - 1).id());
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    void create(@AuthenticationPrincipal AccountPrincipal author, @Valid @RequestBody Submission submission) {
        long authorId = author.id();
        Origin origin = Origin.ACCOUNT;
        if (operatorIds.contains(authorId)) {
            origin = Origin.OPERATOR;
        } else if (pilotIds.contains(authorId)) {
            origin = Origin.PILOT;
        }
        database.sql("""
                INSERT INTO community_request (author_id, title, body, origin)
                VALUES (:author, :title, :body, :origin)
                """)
                .param("author", authorId)
                .param("title", submission.title().strip())
                .param("body", submission.body().strip())
                .param("origin", origin.name())
                .update();
    }

    private static Set<Long> accountIds(String configured) {
        return Arrays.stream(configured.split(","))
                .map(String::strip)
                .filter(value -> !value.isEmpty())
                .map(Long::valueOf)
                .filter(id -> id > 0)
                .collect(Collectors.toUnmodifiableSet());
    }

    enum Origin { ACCOUNT, OPERATOR, PILOT }

    record Submission(
            @NotBlank @Pattern(regexp = "(?s).*[\\p{L}\\p{N}\\p{P}\\p{S}].*") @Size(max = 100) String title,
            @NotBlank @Pattern(regexp = "(?s).*[\\p{L}\\p{N}\\p{P}\\p{S}].*") @Size(max = 2000) String body) {}

    record Entry(long id, String title, String body, Origin origin, Instant createdAt) {}

    record Page(List<Entry> items, Long nextBefore) {}
}
