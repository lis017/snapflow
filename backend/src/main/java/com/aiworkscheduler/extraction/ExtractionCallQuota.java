package com.aiworkscheduler.extraction;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.time.Clock;
import java.time.LocalDate;
import java.time.ZoneOffset;

@Service
class ExtractionCallQuota {
    private final JdbcClient jdbc;
    private final Clock clock;
    private final int dailyLimit;

    ExtractionCallQuota(JdbcClient jdbc, Clock clock,
                        @Value("${app.extraction.daily-provider-calls-per-account:20}") int dailyLimit) {
        if (dailyLimit < 1) throw new IllegalArgumentException("The extraction daily call limit must be positive");
        this.jdbc = jdbc;
        this.clock = clock;
        this.dailyLimit = dailyLimit;
    }

    boolean hasCapacity(long accountId) {
        return jdbc.sql("""
                SELECT 1 FROM extraction_call_quota
                WHERE account_id = :accountId
                  AND (usage_day > :day OR (usage_day = :day AND calls >= :dailyLimit))
                """)
                .param("accountId", accountId).param("day", utcDay()).param("dailyLimit", dailyLimit)
                .query(Integer.class).optional().isEmpty();
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void reserve(long accountId) {
        LocalDate day = utcDay();
        jdbc.sql("""
                INSERT INTO extraction_call_quota (account_id, usage_day, calls)
                VALUES (:accountId, :day, 0)
                ON DUPLICATE KEY UPDATE account_id = account_id
                """)
                .param("accountId", accountId).param("day", day).update();
        int admitted = jdbc.sql("""
                UPDATE extraction_call_quota
                SET calls = CASE WHEN usage_day < :day THEN 1 ELSE calls + 1 END,
                    usage_day = :day
                WHERE account_id = :accountId
                  AND (usage_day < :day OR (usage_day = :day AND calls < :dailyLimit))
                """)
                .param("accountId", accountId).param("day", day).param("dailyLimit", dailyLimit).update();
        if (admitted == 0) throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS);
    }

    private LocalDate utcDay() {
        return LocalDate.ofInstant(clock.instant(), ZoneOffset.UTC);
    }
}
