package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

@Component
class SharedExtractionAccess {
    private final JdbcClient jdbc;

    SharedExtractionAccess(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    boolean allows(AccountPrincipal account) {
        return account != null && jdbc.sql("""
                SELECT COUNT(*) FROM account_kakao_identity
                WHERE account_id = :account AND public_signup = TRUE
                """).param("account", account.id()).query(Integer.class).single() == 0;
    }
}
