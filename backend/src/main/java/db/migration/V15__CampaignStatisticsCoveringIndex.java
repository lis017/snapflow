package db.migration;

import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

import java.sql.SQLException;
import java.sql.Statement;
import java.util.List;

public class V15__CampaignStatisticsCoveringIndex extends BaseJavaMigration {

    private static final String INDEX = "campaign_owner_status_registered_idx";
    private static final List<String> COLUMNS = List.of("owner_id", "status", "registered_at");

    @Override
    public void migrate(Context context) throws SQLException {
        var connection = context.getConnection();
        boolean mysql = "MySQL".equals(connection.getMetaData().getDatabaseProductName());
        try (var statement = connection.createStatement()) {
            String createIndex = "CREATE INDEX " + INDEX + " ON campaign (" + String.join(", ", COLUMNS) + ")";
            if (!mysql) {
                statement.execute(createIndex);
            } else if (!hasMatchingIndex(statement)) {
                createOnlineIndex(statement, createIndex);
            }
        }
    }

    private void createOnlineIndex(Statement statement, String createIndex) throws SQLException {
        int previousTimeout;
        try (var rows = statement.executeQuery("SELECT @@SESSION.lock_wait_timeout")) {
            rows.next();
            previousTimeout = rows.getInt(1);
        }
        statement.execute("SET SESSION lock_wait_timeout = 5");
        try {
            statement.execute(createIndex + " ALGORITHM=INPLACE LOCK=NONE");
        } finally {
            statement.execute("SET SESSION lock_wait_timeout = " + previousTimeout);
        }
    }

    // The guarded deployment job may have installed this index before Flyway runs.
    private boolean hasMatchingIndex(Statement statement) throws SQLException {
        int count = 0;
        try (var rows = statement.executeQuery("SHOW INDEX FROM campaign WHERE Key_name = '" + INDEX + "'")) {
            while (rows.next()) {
                int position = rows.getInt("Seq_in_index") - 1;
                if (position < 0 || position >= COLUMNS.size()
                        || !COLUMNS.get(position).equals(rows.getString("Column_name"))
                        || !rows.getBoolean("Non_unique") || !"BTREE".equals(rows.getString("Index_type"))
                        || rows.getObject("Sub_part") != null || !"A".equals(rows.getString("Collation"))
                        || !"YES".equals(rows.getString("Visible"))) {
                    throw new SQLException("Unexpected definition for " + INDEX);
                }
                count++;
            }
        }
        if (count != 0 && count != COLUMNS.size()) {
            throw new SQLException("Unexpected column count for " + INDEX);
        }
        return count != 0;
    }
}
