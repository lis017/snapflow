package com.aiworkscheduler.account;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.util.Optional;
import java.util.UUID;

@Service
class KakaoAccounts {
    private final JdbcClient jdbc;
    private final AccountInvitation invitation;
    private final PasswordEncoder passwords;

    KakaoAccounts(JdbcClient jdbc, AccountInvitation invitation, PasswordEncoder passwords) {
        this.jdbc = jdbc;
        this.invitation = invitation;
        this.passwords = passwords;
    }

    @Transactional
    public Optional<AccountPrincipal> signIn(String kakaoUserId, boolean connect, String code) {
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
                SELECT u.id, u.email, u.password_hash, u.credential_version, k.kakao_only
                FROM account_kakao_identity k JOIN app_user u ON u.id = k.account_id
                WHERE k.kakao_user_id = :subject
                """).param("subject", kakaoUserId)
                .query((row, i) -> new AccountPrincipal(row.getLong("id"), row.getString("email"),
                        row.getString("password_hash"), row.getLong("credential_version"), row.getBoolean("kakao_only")))
                .optional();
    }

    @Transactional
    public AccountPrincipal provision(String subject) {
        String email = UUID.randomUUID() + AccountPrincipal.INTERNAL_DOMAIN;
        String hash = passwords.encode(UUID.randomUUID().toString());
        var key = new GeneratedKeyHolder();
        try {
            jdbc.sql("INSERT INTO app_user (email, password_hash) VALUES (:email, :password)")
                    .param("email", email).param("password", hash).update(key, "id");
            jdbc.sql("""
                    INSERT INTO account_kakao_identity (account_id, kakao_user_id, public_signup, kakao_only)
                    VALUES (:id, :subject, TRUE, TRUE)
                    """).param("id", key.getKey().longValue()).param("subject", subject).update();
            return new AccountPrincipal(key.getKey().longValue(), email, hash, 0, true);
        } catch (DuplicateKeyException conflict) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }
    }
}
