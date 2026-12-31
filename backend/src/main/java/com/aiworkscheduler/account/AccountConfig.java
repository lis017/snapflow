package com.aiworkscheduler.account;

import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.access.intercept.AuthorizationFilter;

import java.util.Locale;
import java.util.UUID;

@Configuration
class AccountConfig {

    @Bean
    SecurityFilterChain security(HttpSecurity http, JdbcClient jdbc, RememberedDevices rememberedDevices,
                                 @Value("${management.server.port:-1}") int operationsPort,
                                 @Value("${account.registration.enabled:true}") boolean registrationEnabled) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(request -> request.getLocalPort() == operationsPort
                                && request.getRequestURI().equals("/actuator/prometheus")).permitAll()
                        .requestMatchers("/api/auth/register").access(
                                (authentication, context) -> new AuthorizationDecision(registrationEnabled))
                        .requestMatchers("/api/auth/csrf", "/api/auth/options", "/api/auth/claim", "/api/auth/login", "/api/auth/kakao/start", "/error")
                        .permitAll()
                        .requestMatchers("/", "/index.html", "/assets/**", "/manifest.webmanifest",
                                "/sw.js", "/offline.html", "/icons/**").permitAll()
                        .anyRequest().authenticated())
                .requestCache(cache -> cache.disable())
                .exceptionHandling(errors -> errors.authenticationEntryPoint(
                        (request, response, exception) -> response.setStatus(HttpServletResponse.SC_UNAUTHORIZED)))
                .formLogin(login -> login
                        .loginProcessingUrl("/api/auth/login")
                        .usernameParameter("email")
                        .successHandler((request, response, authentication) -> response.setStatus(HttpServletResponse.SC_NO_CONTENT))
                        .failureHandler((request, response, exception) -> response.setStatus(HttpServletResponse.SC_UNAUTHORIZED)))
                .rememberMe(remember -> remember.key(rememberedDevices.getKey()).rememberMeServices(rememberedDevices))
                .logout(logout -> logout
                        .logoutUrl("/api/auth/logout")
                        .logoutSuccessHandler((request, response, authentication) -> response.setStatus(HttpServletResponse.SC_NO_CONTENT)))
                .addFilterBefore(new AccountSessionFilter(jdbc), AuthorizationFilter.class)
                .build();
    }

    @Bean
    RememberedDevices rememberedDevices(UserDetailsService accounts, JdbcClient jdbc,
                                        @Value("${server.servlet.session.cookie.secure:false}") boolean secure) {
        return new RememberedDevices(UUID.randomUUID().toString(), accounts, jdbc, secure);
    }

    @Bean
    UserDetailsService accounts(JdbcClient jdbc) {
        return email -> jdbc.sql("""
                        SELECT u.id, u.email, u.password_hash, u.credential_version, COALESCE(k.kakao_only, FALSE) AS kakao_only
                        FROM app_user u LEFT JOIN account_kakao_identity k ON k.account_id = u.id
                        WHERE u.email = :email
                        """)
                .param("email", normalizeEmail(email))
                .query((row, index) -> new AccountPrincipal(row.getLong("id"), row.getString("email"),
                        row.getString("password_hash"), row.getLong("credential_version"), row.getBoolean("kakao_only")))
                .optional()
                .orElseThrow(() -> new UsernameNotFoundException("Account not found"));
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder(12);
    }

    static String registrationEmail(String email) {
        var normalized = normalizeEmail(email);
        if (normalized.endsWith(AccountPrincipal.INTERNAL_DOMAIN)) {
            throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.BAD_REQUEST);
        }
        return normalized;
    }

    static String normalizeEmail(String email) {
        return email.strip().toLowerCase(Locale.ROOT);
    }
}
