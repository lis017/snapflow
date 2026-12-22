package com.aiworkscheduler.account;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
class KakaoAccounts {
    private final JdbcClient jdbc;
    private final AccountInvitation invitation;

    KakaoAccounts(JdbcClient jdbc, AccountInvitation invitation) {
        this.jdbc = jdbc;
        this.invitation = invitation;
    }

    @Transactional
    public AccountPrincipal signIn(String kakaoUserId, boolean connect, String code) {
        if (kakaoUserId == null || !kakaoUserId.matches("[1-9][0-9]{0,31}")) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        if (connect) {
            long accountId = invitation.redeem(code);
            try {
                jdbc.sql("INSERT INTO account_kakao_identity (account_id, kakao_user_id) VALUES (:account, :subject)")
                        .param("account", accountId).param("subject", kakaoUserId).update();
            } catch (DuplicateKeyException conflict) {
                throw new ResponseStatusException(HttpStatus.CONFLICT);
            }
        }
        return jdbc.sql("""
                SELECT u.id, u.email, u.password_hash, u.credential_version
                FROM account_kakao_identity k JOIN app_user u ON u.id = k.account_id
                WHERE k.kakao_user_id = :subject
                """).param("subject", kakaoUserId)
                .query((row, i) -> new AccountPrincipal(row.getLong("id"), row.getString("email"),
                        row.getString("password_hash"), row.getLong("credential_version")))
                .optional().orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }
}
