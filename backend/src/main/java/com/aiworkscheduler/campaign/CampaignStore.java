package com.aiworkscheduler.campaign;

import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.stereotype.Repository;

import java.sql.Types;
import java.time.Clock;
import java.time.LocalDate;
import java.time.YearMonth;
import java.time.ZoneId;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

@Repository
class CampaignStore {

    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final String COLUMNS = "id, name, status, visit_date, review_due_date, reapply_date, version";
    private static final RowMapper<Campaign> CAMPAIGN_ROW = (row, index) -> new Campaign(
            row.getLong("id"),
            row.getString("name"),
            Campaign.Status.valueOf(row.getString("status")),
            row.getObject("visit_date", LocalDate.class),
            row.getObject("review_due_date", LocalDate.class),
            row.getObject("reapply_date", LocalDate.class),
            row.getLong("version"));

    private final JdbcClient jdbc;
    private final Clock clock;

    CampaignStore(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    List<Campaign> list(long owner) {
        return jdbc.sql("SELECT " + COLUMNS + " FROM campaign WHERE owner_id = :owner ORDER BY id DESC")
                .param("owner", owner)
                .query(CAMPAIGN_ROW)
                .list();
    }

    List<Campaign> pageRows(long owner, Long before, int limit) {
        // Keep the cursor inside the account range even when a global ID scan has a lower estimated cost.
        var query = jdbc.sql("SELECT /*+ INDEX(campaign campaign_owner_idx) */ " + COLUMNS
                        + " FROM campaign WHERE owner_id = :owner"
                        + (before == null ? "" : " AND id < :before") + " ORDER BY id DESC LIMIT :limit")
                .param("owner", owner)
                .param("limit", limit);
        if (before != null) query.param("before", before);
        return query.query(CAMPAIGN_ROW).list();
    }

    Optional<Campaign.Status> status(long owner, long id) {
        return jdbc.sql("SELECT status FROM campaign WHERE owner_id = :owner AND id = :id")
                .param("owner", owner).param("id", id)
                .query((row, index) -> Campaign.Status.valueOf(row.getString("status"))).optional();
    }

    Optional<Campaign> find(long owner, long id) {
        return jdbc.sql("SELECT " + COLUMNS + " FROM campaign WHERE owner_id = :owner AND id = :id")
                .param("owner", owner).param("id", id).query(CAMPAIGN_ROW).optional();
    }

    List<Campaign> inMonth(long owner, YearMonth month) {
        return jdbc.sql("""
                SELECT %s FROM campaign
                JOIN (
                    SELECT id AS campaign_id FROM campaign
                    WHERE owner_id = :owner AND visit_date BETWEEN :first AND :last
                    UNION
                    SELECT id FROM campaign
                    WHERE owner_id = :owner AND review_due_date BETWEEN :first AND :last
                    UNION
                    SELECT id FROM campaign
                    WHERE owner_id = :owner AND reapply_date BETWEEN :first AND :last
                ) AS scheduled ON campaign.id = scheduled.campaign_id
                """.formatted(COLUMNS))
                .param("owner", owner)
                .param("first", month.atDay(1), Types.DATE)
                .param("last", month.atEndOfMonth(), Types.DATE)
                .query(CAMPAIGN_ROW)
                .list();
    }

    Statistics statistics(long owner, YearMonth month) {
        long from = month.atDay(1).atStartOfDay(SEOUL).toEpochSecond();
        long until = month.plusMonths(1).atDay(1).atStartOfDay(SEOUL).toEpochSecond();
        var counts = new EnumMap<Campaign.Status, Long>(Campaign.Status.class);
        for (var status : Campaign.Status.values()) counts.put(status, 0L);

        return jdbc.sql("""
                SELECT status, COUNT(*) AS total,
                       COUNT(CASE WHEN registered_at >= :from_time AND registered_at < :until_time THEN 1 END) AS in_month,
                       COUNT(CASE WHEN registered_at IS NULL THEN 1 END) AS unrecorded
                FROM campaign WHERE owner_id = :owner GROUP BY status
                """)
                .param("owner", owner).param("from_time", from).param("until_time", until)
                .query(rows -> {
                    long registered = 0;
                    long unknown = 0;
                    while (rows.next()) {
                        counts.put(Campaign.Status.valueOf(rows.getString("status")), rows.getLong("total"));
                        registered += rows.getLong("in_month");
                        unknown += rows.getLong("unrecorded");
                    }
                    return new Statistics(month.toString(), registered, unknown, counts);
                });
    }

    record Statistics(String month, long monthlyRegistered, long unknownRegistration,
                      Map<Campaign.Status, Long> statusCounts) {}

    Optional<Registration> findRegistration(long owner, String key) {
        return jdbc.sql("SELECT " + COLUMNS + ", registration_fingerprint FROM campaign "
                        + "WHERE owner_id = :owner AND registration_key = :key")
                .param("owner", owner).param("key", key)
                .query((row, index) -> new Registration(
                        CAMPAIGN_ROW.mapRow(row, index), row.getString("registration_fingerprint")))
                .optional();
    }

    record Registration(Campaign campaign, String fingerprint) {}

    Campaign insert(long owner, Campaign.Input input, String registrationKey, String fingerprint) {
        var key = new GeneratedKeyHolder();
        var statement = jdbc.sql("""
                INSERT INTO campaign (owner_id, name, status, visit_date, review_due_date, reapply_date, registered_at,
                                      registration_key, registration_fingerprint)
                VALUES (:owner, :name, :status, :visit, :review, :reapply, :registered, :registration_key, :fingerprint)
                """).param("owner", owner).param("registered", clock.instant().getEpochSecond())
                .param("registration_key", registrationKey, Types.VARCHAR)
                .param("fingerprint", fingerprint, Types.CHAR);
        bind(statement, input).update(key, "id");
        return input.toCampaign(key.getKey().longValue(), 0);
    }

    boolean update(long owner, long id, long version, Campaign.Input input) {
        var statement = jdbc.sql("""
                UPDATE campaign SET name = :name, status = :status,
                    visit_date = :visit, review_due_date = :review, reapply_date = :reapply, version = version + 1
                WHERE id = :id AND owner_id = :owner AND version = :version
                """)
                .param("id", id)
                .param("owner", owner).param("version", version);
        return bind(statement, input).update() == 1;
    }

    boolean delete(long owner, long id) {
        jdbc.sql("""
                DELETE FROM email_reminder WHERE campaign_id IN (
                    SELECT id FROM campaign WHERE id = :id AND owner_id = :owner
                )
                """).param("id", id).param("owner", owner).update();
        return jdbc.sql("DELETE FROM campaign WHERE id = :id AND owner_id = :owner")
                .param("id", id).param("owner", owner).update() == 1;
    }

    private JdbcClient.StatementSpec bind(JdbcClient.StatementSpec statement, Campaign.Input input) {
        return statement.param("name", input.name().strip())
                .param("status", input.status().name())
                .param("visit", input.visitDate(), Types.DATE)
                .param("review", input.reviewDueDate(), Types.DATE)
                .param("reapply", input.reapplyDate(), Types.DATE);
    }
}
