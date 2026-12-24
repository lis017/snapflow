package com.aiworkscheduler.campaign;

import db.migration.V15__CampaignStatisticsCoveringIndex;
import org.flywaydb.core.api.migration.Context;
import org.junit.jupiter.api.Test;
import org.testcontainers.containers.MySQLContainer;

import java.sql.DriverManager;
import java.sql.SQLException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class CampaignStatisticsMigrationIT {

    @Test
    void createsOrAdoptsAVisibleMatchingIndexAndRejectsMismatches() throws Exception {
        try (var mysql = new MySQLContainer<>("mysql:8.4.13")) {
            mysql.start();
            try (var connection = DriverManager.getConnection(mysql.getJdbcUrl(), mysql.getUsername(), mysql.getPassword());
                 var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE campaign (owner_id BIGINT, status VARCHAR(24), registered_at BIGINT)");
                statement.execute("INSERT INTO campaign VALUES (1, 'APPLIED', NULL)");
                statement.execute("SET SESSION lock_wait_timeout = 20");
                var context = mock(Context.class);
                when(context.getConnection()).thenReturn(connection);
                var migration = new V15__CampaignStatisticsCoveringIndex();
                migration.migrate(context);
                migration.migrate(context);
                try (var row = statement.executeQuery("SELECT COUNT(*), @@SESSION.lock_wait_timeout FROM campaign")) {
                    assertTrue(row.next());
                    assertEquals(1, row.getInt(1));
                    assertEquals(20, row.getInt(2));
                }
                statement.execute("ALTER TABLE campaign ALTER INDEX campaign_owner_status_registered_idx INVISIBLE");
                assertThrows(SQLException.class, () -> migration.migrate(context));
            }
        }
    }
}
