package com.aiworkscheduler.account;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;

@Service
class AccountLifecycle {

    private final JdbcClient jdbc;
    private final PasswordEncoder passwords;

    AccountLifecycle(JdbcClient jdbc, PasswordEncoder passwords) {
        this.jdbc = jdbc;
        this.passwords = passwords;
    }

    @Transactional
    public void changePassword(AccountPrincipal account, String current, String next) {
        if (account.kakaoOnly()) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        validatePasswordBytes(next);
        verifyAndLock(account, current);
        jdbc.sql("""
                UPDATE app_user SET password_hash = :hash, credential_version = credential_version + 1
                WHERE id = :id
                """).param("hash", passwords.encode(next)).param("id", account.id()).update();
        jdbc.sql("DELETE FROM account_remembered_device WHERE account_id = :id")
                .param("id", account.id()).update();
    }

    @Transactional
    public void delete(AccountPrincipal account, String current) {
        verifyAndLock(account, current);
        deleteOwnedData(account.id());
    }

    @Transactional
    public void deleteKakao(AccountPrincipal account) {
        if (!account.kakaoOnly()) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        var credential = lockCredential(account);
        if (credential.version() != account.credentialVersion()) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        deleteOwnedData(account.id());
    }

    private void deleteOwnedData(long owner) {
        jdbc.sql("DELETE FROM email_reminder WHERE campaign_id IN (SELECT id FROM campaign WHERE owner_id = :id)")
                .param("id", owner).update();
        jdbc.sql("DELETE FROM campaign WHERE owner_id = :id").param("id", owner).update();
        jdbc.sql("DELETE FROM app_user WHERE id = :id").param("id", owner).update();
    }

    private void verifyAndLock(AccountPrincipal account, String current) {
        validatePasswordBytes(current);
        var credential = lockCredential(account);
        if (credential.version() != account.credentialVersion()) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        if (!passwords.matches(current, credential.hash())) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    }

    private Credential lockCredential(AccountPrincipal account) {
        return jdbc.sql("SELECT password_hash, credential_version FROM app_user WHERE id = :id FOR UPDATE")
                .param("id", account.id()).query((row, index) -> new Credential(
                        row.getString("password_hash"), row.getLong("credential_version")))
                .optional().orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }

    static void validatePasswordBytes(String password) {
        if (password.getBytes(StandardCharsets.UTF_8).length > 72 || password.indexOf('\0') >= 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }

    private record Credential(String hash, long version) {}
}
