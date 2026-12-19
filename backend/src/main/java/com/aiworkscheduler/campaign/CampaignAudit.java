package com.aiworkscheduler.campaign;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.sql.Types;
import java.time.Clock;
import java.util.List;

@Repository
class CampaignAudit {
    enum Action { CREATED, STATUS_CHANGED, DELETED }
    record Event(Action action, Campaign.Status beforeStatus, Campaign.Status afterStatus, long occurredAt) {}

    private final JdbcClient jdbc;
    private final Clock clock;

    CampaignAudit(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    void append(long owner, long campaign, Action action, Campaign.Status before, Campaign.Status after) {
        jdbc.sql("""
                INSERT INTO campaign_audit (owner_id,campaign_id,action,before_status,after_status,occurred_at)
                VALUES (:owner,:campaign,:action,:before,:after,:time)
                """).param("owner", owner).param("campaign", campaign).param("action", action.name())
                .param("before", before == null ? null : before.name(), Types.VARCHAR)
                .param("after", after == null ? null : after.name(), Types.VARCHAR)
                .param("time", clock.millis()).update();
    }

    List<Event> latest(long owner, long campaign, int limit) {
        return jdbc.sql("""
                SELECT action,before_status,after_status,occurred_at FROM campaign_audit
                WHERE owner_id=:owner AND campaign_id=:campaign ORDER BY seq DESC LIMIT :limit
                """).param("owner", owner).param("campaign", campaign).param("limit", limit)
                .query((row, index) -> new Event(Action.valueOf(row.getString("action")),
                        status(row.getString("before_status")), status(row.getString("after_status")),
                        row.getLong("occurred_at"))).list();
    }

    private static Campaign.Status status(String raw) {
        return raw == null ? null : Campaign.Status.valueOf(raw);
    }
}
