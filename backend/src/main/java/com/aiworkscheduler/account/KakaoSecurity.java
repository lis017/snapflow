package com.aiworkscheduler.account;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClient;
import org.springframework.security.oauth2.client.registration.InMemoryClientRegistrationRepository;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizedClientRepository;
import org.springframework.security.oauth2.core.OAuth2AuthenticationException;
import org.springframework.security.oauth2.core.user.OAuth2User;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.context.NullSecurityContextRepository;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.time.Instant;
import java.time.Duration;

@Configuration
class KakaoSecurity {
    private static final String RECENT_KAKAO = KakaoSecurity.class.getName() + ".recent";

    static boolean recentlyAuthenticated(HttpServletRequest request, AccountPrincipal account) {
        var session = request.getSession(false);
        return session != null && session.getAttribute(RECENT_KAKAO) instanceof RecentLogin login
                && login.accountId() == account.id() && Instant.now().isBefore(login.expiresAt());
    }

    private record RecentLogin(long accountId, Instant expiresAt) implements java.io.Serializable {}
    @Bean
    @Order(1)
    SecurityFilterChain kakaoChain(HttpSecurity http, KakaoLoginSettings settings,
                                  KakaoAccounts accounts, RememberedDevices devices,
                                  @Value("${account.kakao.signup.enabled:${account.registration.enabled:true}}")
                                  boolean publicSignup) throws Exception {
        http.securityMatcher("/oauth2/authorization/kakao", "/login/oauth2/code/kakao")
                .requestCache(cache -> cache.disable())
                .securityContext(context -> context.securityContextRepository(new NullSecurityContextRepository()))
                .authorizeHttpRequests(requests -> requests.anyRequest().permitAll());
        if (!settings.enabled()) {
            return http.addFilterBefore((request, response, chain) ->
                    ((HttpServletResponse) response).setStatus(404),
                    org.springframework.security.web.access.intercept.AuthorizationFilter.class).build();
        }
        var localSessions = new HttpSessionSecurityContextRepository();
        var registrations = new InMemoryClientRegistrationRepository(settings.registration());
        return http.oauth2Login(oauth -> oauth
                .loginPage("/")
                .clientRegistrationRepository(registrations)
                .authorizedClientRepository(new CallbackOnlyClient())
                .authorizationEndpoint(endpoint -> endpoint
                        .authorizationRequestResolver(KakaoAuthorizationFlow.resolver(registrations))
                        .authorizationRequestRepository(new KakaoAuthorizationFlow()))
                .failureHandler((request, response, cause) -> fail(response))
                .successHandler((request, response, external) -> {
                    AccountPrincipal account;
                    KakaoAuthorizationFlow.Intent intent;
                    try {
                        intent = KakaoAuthorizationFlow.callback(request);
                        var user = (OAuth2User) external.getPrincipal();
                        var linked = accounts.signIn(user.getName(), intent.linkCode() != null, intent.linkCode());
                        if (linked.isPresent()) account = linked.get();
                        else if (publicSignup && intent.linkCode() == null) {
                            try {
                                account = accounts.provision(user.getName());
                            } catch (ResponseStatusException conflict) {
                                account = accounts.signIn(user.getName(), false, null).orElseThrow(() -> conflict);
                            }
                        } else {
                            SecurityContextHolder.clearContext();
                            fail(response);
                            return;
                        }
                    } catch (ResponseStatusException | OAuth2AuthenticationException denied) {
                        SecurityContextHolder.clearContext();
                        fail(response);
                        return;
                    }
                    Authentication local = UsernamePasswordAuthenticationToken.authenticated(
                            account, null, account.getAuthorities());
                    var context = SecurityContextHolder.createEmptyContext();
                    context.setAuthentication(local);
                    SecurityContextHolder.setContext(context);
                    localSessions.saveContext(context, request, response);
                    request.getSession().setAttribute(RECENT_KAKAO,
                            new RecentLogin(account.id(), Instant.now().plus(Duration.ofMinutes(5))));
                    devices.completeLogin(request, response, local, intent.remember());
                    response.sendRedirect("/");
                })).build();
    }

    private static void fail(HttpServletResponse response) throws IOException {
        response.sendRedirect("/#kakao-error");
    }

    private static final class CallbackOnlyClient implements OAuth2AuthorizedClientRepository {
        @Override
        public <T extends OAuth2AuthorizedClient> T loadAuthorizedClient(
                String registrationId, Authentication principal, HttpServletRequest request) { return null; }

        @Override
        public void saveAuthorizedClient(OAuth2AuthorizedClient client, Authentication principal,
                                         HttpServletRequest request, HttpServletResponse response) {}

        @Override
        public void removeAuthorizedClient(String registrationId, Authentication principal,
                                           HttpServletRequest request, HttpServletResponse response) {}
    }
}
