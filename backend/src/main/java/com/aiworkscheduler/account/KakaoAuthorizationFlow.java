package com.aiworkscheduler.account;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.client.web.AuthorizationRequestRepository;
import org.springframework.security.oauth2.client.web.DefaultOAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.web.HttpSessionOAuth2AuthorizationRequestRepository;
import org.springframework.security.oauth2.core.OAuth2AuthenticationException;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;

import java.io.Serializable;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

final class KakaoAuthorizationFlow implements AuthorizationRequestRepository<OAuth2AuthorizationRequest> {
    private static final String INTENT = KakaoAuthorizationFlow.class.getName() + ".intent";
    private static final Duration MAX_AGE = Duration.ofMinutes(10);
    private final HttpSessionOAuth2AuthorizationRequestRepository delegate = new HttpSessionOAuth2AuthorizationRequestRepository();

    record Intent(boolean remember, String linkCode, Instant expiresAt) implements Serializable {
        boolean valid() {
            return Instant.now().isBefore(expiresAt);
        }
    }

    private static final String SIGNUP = KakaoAuthorizationFlow.class.getName() + ".signup";

    record Signup(String nonce, String subject, boolean remember, Instant expiresAt, AtomicBoolean claimed)
            implements Serializable {
        boolean claim() { return claimed.compareAndSet(false, true); }

        void release() { claimed.set(false); }
    }

    static String prepareSignup(HttpServletRequest request, String subject, Intent intent) {
        String nonce = UUID.randomUUID().toString();
        request.getSession().setAttribute(SIGNUP, new Signup(nonce, subject, intent.remember(), intent.expiresAt(), new AtomicBoolean()));
        return nonce;
    }

    static Signup claimSignup(HttpServletRequest request, String nonce) {
        var session = request.getSession(false);
        if (session != null && session.getAttribute(SIGNUP) instanceof Signup signup
                && signup.nonce().equals(nonce) && Instant.now().isBefore(signup.expiresAt()) && signup.claim()) return signup;
        return null;
    }

    static void clearSignup(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session != null) session.removeAttribute(SIGNUP);
    }

    static void begin(HttpServletRequest request, boolean remember, String linkCode) {
        clearSignup(request);
        request.getSession().setAttribute(INTENT, new Intent(remember, linkCode, Instant.now().plus(MAX_AGE)));
    }

    static Intent callback(HttpServletRequest request) {
        if (request.getAttribute(INTENT) instanceof Intent intent && intent.valid()) return intent;
        throw new OAuth2AuthenticationException("missing_login_intent");
    }

    static OAuth2AuthorizationRequestResolver resolver(ClientRegistrationRepository registrations) {
        var resolver = new DefaultOAuth2AuthorizationRequestResolver(registrations, "/oauth2/authorization");
        return new OAuth2AuthorizationRequestResolver() {
            @Override
            public OAuth2AuthorizationRequest resolve(HttpServletRequest request) {
                return promptForLink(resolver.resolve(request), request);
            }

            @Override
            public OAuth2AuthorizationRequest resolve(HttpServletRequest request, String registrationId) {
                return promptForLink(resolver.resolve(request, registrationId), request);
            }
        };
    }

    private static OAuth2AuthorizationRequest promptForLink(OAuth2AuthorizationRequest authorization,
                                                              HttpServletRequest request) {
        var session = request.getSession(false);
        if (authorization == null || session == null || !(session.getAttribute(INTENT) instanceof Intent intent)
                || intent.linkCode() == null) return authorization;
        return OAuth2AuthorizationRequest.from(authorization)
                .authorizationRequestUri(builder -> builder.queryParam("prompt", "login").build()).build();
    }

    @Override
    public OAuth2AuthorizationRequest loadAuthorizationRequest(HttpServletRequest request) {
        return delegate.loadAuthorizationRequest(request);
    }

    @Override
    public void saveAuthorizationRequest(OAuth2AuthorizationRequest requestToSave, HttpServletRequest request,
                                         HttpServletResponse response) {
        if (requestToSave == null) {
            delegate.saveAuthorizationRequest(null, request, response);
            return;
        }
        var session = request.getSession(false);
        var pending = session == null ? null : session.getAttribute(INTENT);
        if (session != null) session.removeAttribute(INTENT);
        if (!(pending instanceof Intent intent) || !intent.valid()) {
            throw new OAuth2AuthenticationException("missing_login_intent");
        }
        var bound = OAuth2AuthorizationRequest.from(requestToSave)
                .attributes(attributes -> attributes.put(INTENT, intent)).build();
        delegate.saveAuthorizationRequest(bound, request, response);
    }

    @Override
    public OAuth2AuthorizationRequest removeAuthorizationRequest(HttpServletRequest request, HttpServletResponse response) {
        var saved = delegate.removeAuthorizationRequest(request, response);
        if (saved == null || !(saved.getAttribute(INTENT) instanceof Intent intent) || !intent.valid()) return null;
        request.setAttribute(INTENT, intent);
        return saved;
    }
}
