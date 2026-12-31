package com.aiworkscheduler.account;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.HexFormat;

@Service
class AccountInvitation {
    private final JdbcClient jdbc;
    private final PasswordEncoder passwords;
    private final String digest;
    private final long accountId;
    private final Instant expiresAt;

    AccountInvitation(JdbcClient jdbc, PasswordEncoder passwords,
                      @Value("${PILOT_CLAIM_SHA256:}") String digest,
                      @Value("${PILOT_CLAIM_ACCOUNT_ID:0}") long accountId,
                      @Value("${PILOT_CLAIM_EXPIRES_AT:}") String expiresAt) {
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.digest = digest;
        this.accountId = accountId;
        if (digest.isEmpty() && accountId == 0 && expiresAt.isEmpty()) {
            this.expiresAt = Instant.EPOCH;
        } else {
            if (!digest.matches("[a-f0-9]{64}") || accountId < 1 || expiresAt.isEmpty()) {
                throw new IllegalArgumentException("An invitation requires a digest, account ID and expiration");
            }
            this.expiresAt = Instant.parse(expiresAt);
        }
    }

    void validate(String invite) {
        if (invite == null || !invite.matches("[A-Za-z0-9_-]{43}")
                || !Instant.now().isBefore(expiresAt)
                || !MessageDigest.isEqual(digest.getBytes(StandardCharsets.US_ASCII),
                    HexFormat.of().formatHex(TokenDigest.sha256(invite)).getBytes(StandardCharsets.US_ASCII))) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }

    long redeem(String invite) {
        validate(invite);
        jdbc.sql("SELECT id FROM app_user WHERE id = :id FOR UPDATE")
                .param("id", accountId).query(Long.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));

        try {
            jdbc.sql("INSERT INTO account_claim_redemption (invite_digest) VALUES (:digest)")
                    .param("digest", digest).update();
        } catch (DuplicateKeyException used) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return accountId;
    }

    @Transactional
    public void claim(String invite, String email, String password) {
        validate(invite);
        AccountLifecycle.validatePasswordBytes(password);
        String hash = passwords.encode(password);
        redeem(invite);
        try {
            jdbc.sql("""
                    UPDATE app_user SET email = :email, password_hash = :hash,
                                        credential_version = credential_version + 1
                    WHERE id = :id
                    """).param("email", AccountConfig.registrationEmail(email)).param("hash", hash).param("id", accountId).update();
        } catch (DuplicateKeyException conflict) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }
        jdbc.sql("DELETE FROM account_remembered_device WHERE account_id = :id").param("id", accountId).update();
    }
}
