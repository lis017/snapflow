package com.aiworkscheduler.account;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.web.authentication.rememberme.AbstractRememberMeServices;
import org.springframework.security.web.authentication.rememberme.InvalidCookieException;

import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;

final class RememberedDevices extends AbstractRememberMeServices {
    private static final String COOKIE = "snapflow-remember";
    private static final int MAX_AGE = (int) Duration.ofDays(30).toSeconds();
    private static final SecureRandom RANDOM = new SecureRandom();
    private final JdbcClient jdbc;

    RememberedDevices(String key, UserDetailsService accounts, JdbcClient jdbc, boolean secure) {
        super(key, accounts);
        this.jdbc = jdbc;
        setCookieName(COOKIE);
        setCookieCustomizer(cookie -> cookie.setAttribute("SameSite", "Lax"));
        setParameter("remember-device");
        setUseSecureCookie(secure);
        setTokenValiditySeconds(MAX_AGE);
    }

    @Override
    public void loginSuccess(HttpServletRequest request, HttpServletResponse response, Authentication authentication) {
        completeLogin(request, response, authentication, rememberMeRequested(request, getParameter()));
    }

    void completeLogin(HttpServletRequest request, HttpServletResponse response, Authentication authentication, boolean remember) {
        if (remember) onLoginSuccess(request, response, authentication);
        else if (extractRememberMeCookie(request) != null) logout(request, response, authentication);
    }

    @Override
    protected void onLoginSuccess(HttpServletRequest request, HttpServletResponse response, Authentication authentication) {
        AccountPrincipal principal = (AccountPrincipal) authentication.getPrincipal();
        forget(request);
        byte[] random = new byte[32];
        RANDOM.nextBytes(random);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(random);
        long now = Instant.now().getEpochSecond();
        jdbc.sql("DELETE FROM account_remembered_device WHERE expires_epoch <= :now").param("now", now).update();
        jdbc.sql("""
                INSERT INTO account_remembered_device (token_digest, account_id, credential_version, expires_epoch)
                SELECT :token, id, credential_version, :expiry FROM app_user
                WHERE id = :account AND credential_version = :version
                """).param("token", TokenDigest.hex(token)).param("expiry", now + MAX_AGE)
                .param("account", principal.id()).param("version", principal.credentialVersion()).update();
        setCookie(new String[]{token}, MAX_AGE, request, response);
    }

    @Override
    protected UserDetails processAutoLoginCookie(String[] parts, HttpServletRequest request, HttpServletResponse response) {
        String digest = digest(parts);
        if (digest == null) throw new InvalidCookieException("Invalid remembered device");
        var device = jdbc.sql("""
                SELECT u.email, u.id, u.credential_version FROM account_remembered_device d
                JOIN app_user u ON u.id = d.account_id AND u.credential_version = d.credential_version
                WHERE d.token_digest = :token AND d.expires_epoch > :now
                """).param("token", digest).param("now", Instant.now().getEpochSecond())
                .query((row, n) -> new Device(row.getString("email"), row.getLong("id"), row.getLong("credential_version")))
                .optional().orElseThrow(() -> new InvalidCookieException("Unknown or expired remembered device"));
        AccountPrincipal principal = (AccountPrincipal) getUserDetailsService().loadUserByUsername(device.email());
        if (principal.id() != device.accountId() || principal.credentialVersion() != device.version()) {
            throw new InvalidCookieException("Credentials changed");
        }
        return principal;
    }

    @Override
    public void logout(HttpServletRequest request, HttpServletResponse response, Authentication authentication) {
        forget(request);
        super.logout(request, response, authentication);
    }

    private void forget(HttpServletRequest request) {
        String cookie = extractRememberMeCookie(request);
        if (cookie == null) return;
        String digest;
        try {
            digest = digest(decodeCookie(cookie));
        } catch (InvalidCookieException ignored) {
            return;
        }
        if (digest != null) jdbc.sql("DELETE FROM account_remembered_device WHERE token_digest = :digest")
                .param("digest", digest).update();
    }

    private static String digest(String[] parts) {
        return parts.length == 1 && parts[0].matches("[A-Za-z0-9_-]{43}") ? TokenDigest.hex(parts[0]) : null;
    }

    private record Device(String email, long accountId, long version) {}
}
