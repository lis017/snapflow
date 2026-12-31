package com.aiworkscheduler.extraction;

import jakarta.servlet.http.HttpSession;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;
import org.springframework.web.util.WebUtils;

import java.lang.ref.WeakReference;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

@Service
public class BlogOpenRouterSession {
    public static final String CALLBACK = "/api/campaigns/blog-draft/openrouter/callback";
    private static final String PENDING = BlogOpenRouterSession.class.getName() + ".pending";
    private static final String CONNECTION = BlogOpenRouterSession.class.getName() + ".connection";
    private static final Duration AUTHORIZATION_TTL = Duration.ofMinutes(5);
    private static final Duration CONNECTION_TTL = Duration.ofMinutes(30);
    private static final SecureRandom RANDOM = new SecureRandom();

    private final OpenRouterBlogClient provider;
    private final Clock clock;
    private final URI callback;

    BlogOpenRouterSession(OpenRouterBlogClient provider, Clock clock,
                          @Value("${app.blog-draft.enabled:false}") boolean blogEnabled,
                          @Value("${app.blog-draft.openrouter.enabled:false}") boolean enabled,
                          @Value("${app.blog-draft.openrouter.callback-url:}") String callbackUrl,
                          @Value("${server.servlet.session.cookie.secure:false}") boolean secureCookie) {
        this.provider = provider;
        this.clock = clock;
        this.callback = blogEnabled && enabled ? canonicalCallback(callbackUrl, secureCookie) : null;
    }

    private static URI canonicalCallback(String uri, boolean secureCookie) {
        URI configured;
        try {
            configured = URI.create(uri);
        } catch (IllegalArgumentException ignored) {
            throw new IllegalArgumentException("Invalid OpenRouter callback URL");
        }
        if (!secureCookie || !"https".equals(configured.getScheme()) || configured.getHost() == null
                || configured.getRawUserInfo() != null || !CALLBACK.equals(configured.getRawPath())
                || configured.getRawQuery() != null || configured.getRawFragment() != null) {
            throw new IllegalArgumentException("OpenRouter requires a canonical HTTPS callback and Secure session cookie");
        }
        return configured;
    }

    public boolean enabled() {
        return callback != null;
    }

    public URI start(long accountId, HttpSession session, boolean photo) {
        requireEnabled();
        var pending = new Pending(accountId, randomToken(), randomToken(), clock.instant().plus(AUTHORIZATION_TTL), photo);
        synchronized (WebUtils.getSessionMutex(session)) {
            session.setAttribute(PENDING, pending);
        }
        return UriComponentsBuilder.fromUriString("https://openrouter.ai/auth")
                .queryParam("callback_url", "{callback}").queryParam("state", "{state}")
                .queryParam("code_challenge", "{challenge}").queryParam("code_challenge_method", "S256")
                .queryParam("key_label", "SnapFlow").queryParam("expiration", "1-hour")
                .encode().buildAndExpand(callback.toASCIIString(), pending.state, challenge(pending.verifier)).toUri();
    }

    public boolean photoReturn(long accountId, HttpSession session, String state) {
        if (session == null || state == null || state.length() != 43) return false;
        synchronized (WebUtils.getSessionMutex(session)) {
            return session.getAttribute(PENDING) instanceof Pending pending && pending.photo
                    && pending.accountId == accountId && pending.expiresAt.isAfter(clock.instant())
                    && matchesState(pending, state);
        }
    }

    private static boolean matchesState(Pending pending, String state) {
        return MessageDigest.isEqual(pending.state.getBytes(StandardCharsets.US_ASCII),
                state.getBytes(StandardCharsets.UTF_8));
    }

    public boolean complete(long accountId, HttpSession session, String state, String code) {
        requireEnabled();
        if (session == null || state == null || state.length() != 43 || code == null
                || code.isBlank() || code.length() > 512) return false;
        var mutex = WebUtils.getSessionMutex(session);
        Object exchange = new Object();
        Pending pending;
        synchronized (mutex) {
            if (!(session.getAttribute(PENDING) instanceof Pending attempt)
                    || attempt.accountId != accountId || !attempt.expiresAt.isAfter(clock.instant())
                    || !matchesState(attempt, state)) return false;
            pending = attempt;
            // Consume the pending state before calling the provider. A new start or disconnect supersedes it.
            session.setAttribute(PENDING, exchange);
        }
        try {
            String key = provider.exchange(code, pending.verifier);
            synchronized (mutex) {
                if (session.getAttribute(PENDING) != exchange || !pending.expiresAt.isAfter(clock.instant())) return false;
                var connection = new Connection(accountId, key, clock.instant().plus(CONNECTION_TTL));
                session.setAttribute(CONNECTION, connection);
                expireConnection(session, connection.marker);
                return true;
            }
        } catch (ResponseStatusException | IllegalStateException ignored) {
            return false;
        } finally {
            synchronized (mutex) {
                try {
                    if (session.getAttribute(PENDING) == exchange) session.removeAttribute(PENDING);
                } catch (IllegalStateException ignored) {
                    // Logout invalidated the session during the exchange.
                }
            }
        }
    }

    public boolean connected(long accountId, HttpSession session) {
        return enabled() && connection(accountId, session) != null;
    }

    public void disconnect(HttpSession session) {
        requireEnabled();
        if (session == null) return;
        synchronized (WebUtils.getSessionMutex(session)) {
            session.removeAttribute(PENDING);
            session.removeAttribute(CONNECTION);
        }
    }

    BlogDrafts.Draft generate(long accountId, HttpSession session, String instructions, String input,
                              Map<String, Object> format, Function<String, BlogDrafts.Draft> decode) {
        return generate(accountId, session, key -> provider.generate(key, instructions, input, format), decode);
    }

    Draft generatePhoto(long accountId, HttpSession session, String instructions, String reference,
                        String image, Map<String, Object> format, Function<String, Draft> decode) {
        return generate(accountId, session, key -> provider.generatePhoto(key, instructions, reference, image, format), decode);
    }

    private <T> T generate(long accountId, HttpSession session, Function<String, String> request,
                           Function<String, T> decode) {
        var connection = enabled() ? connection(accountId, session) : null;
        if (connection == null) throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED);
        try {
            String output = request.apply(connection.key);
            if (output.contains(connection.key)) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
            var draft = decode.apply(output);
            if (draft.toString().contains(connection.key)) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
            if (connection(accountId, session) != connection) throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED);
            return draft;
        } catch (ResponseStatusException exception) {
            if (exception.getStatusCode() == HttpStatus.PRECONDITION_FAILED) {
                clearConnection(session, connection.marker);
            }
            throw exception;
        }
    }

    private static void expireConnection(HttpSession session, Object marker) {
        // Expire even while other app traffic keeps the HttpSession alive. The timer holds no key.
        var reference = new WeakReference<>(session);
        CompletableFuture.delayedExecutor(CONNECTION_TTL.toSeconds(), TimeUnit.SECONDS).execute(() -> {
            var current = reference.get();
            if (current != null) clearConnection(current, marker);
        });
    }

    private static void clearConnection(HttpSession session, Object marker) {
        try {
            synchronized (WebUtils.getSessionMutex(session)) {
                if (session.getAttribute(CONNECTION) instanceof Connection current && current.marker == marker) {
                    session.removeAttribute(CONNECTION);
                }
            }
        } catch (IllegalStateException ignored) {
            // Logout already removed the connection.
        }
    }

    private Connection connection(long accountId, HttpSession session) {
        if (session == null) return null;
        try {
            synchronized (WebUtils.getSessionMutex(session)) {
                if (!(session.getAttribute(CONNECTION) instanceof Connection current)) return null;
                if (current.accountId != accountId || !current.expiresAt.isAfter(clock.instant())) {
                    session.removeAttribute(CONNECTION);
                    return null;
                }
                return current;
            }
        } catch (IllegalStateException ignored) {
            return null;
        }
    }

    private void requireEnabled() {
        if (!enabled()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    private static String randomToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static String challenge(String verifier) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable", exception);
        }
    }

    private record Pending(long accountId, String state, String verifier, Instant expiresAt, boolean photo) {}

    private static final class Connection {
        private final long accountId;
        private final String key;
        private final Object marker = new Object();
        private final Instant expiresAt;

        private Connection(long accountId, String key, Instant expiresAt) {
            this.accountId = accountId;
            this.key = key;
            this.expiresAt = expiresAt;
        }
    }
}
