package com.aiworkscheduler.account;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.authentication.logout.SecurityContextLogoutHandler;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;


@RestController
@RequestMapping("/api/auth")
class AccountController {

    private final JdbcClient jdbc;
    private final PasswordEncoder passwords;
    private final AccountLifecycle lifecycle;
    private final AccountInvitation invitation;
    private final RememberedDevices rememberedDevices;
    private final boolean registrationEnabled;
    private final KakaoLoginSettings kakao;

    AccountController(JdbcClient jdbc, PasswordEncoder passwords, AccountLifecycle lifecycle,
                      AccountInvitation invitation, RememberedDevices rememberedDevices, KakaoLoginSettings kakao,
                      @Value("${account.registration.enabled:true}") boolean registrationEnabled) {
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.lifecycle = lifecycle;
        this.invitation = invitation;
        this.rememberedDevices = rememberedDevices;
        this.registrationEnabled = registrationEnabled;
        this.kakao = kakao;
    }

    @GetMapping("/csrf")
    CsrfToken csrf(CsrfToken token) {
        return token;
    }

    @PostMapping("/register")
    @ResponseStatus(HttpStatus.CREATED)
    void register(@Valid @RequestBody Registration request) {
        AccountLifecycle.validatePasswordBytes(request.password());
        String email = AccountConfig.registrationEmail(request.email());
        try {
            jdbc.sql("INSERT INTO app_user (email, password_hash) VALUES (:email, :hash)")
                    .param("email", email)
                    .param("hash", passwords.encode(request.password()))
                    .update();
        } catch (DuplicateKeyException exception) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }
    }

    @GetMapping("/options")
    LoginOptions options() {
        return new LoginOptions(registrationEnabled, kakao.enabled());
    }

    @PostMapping("/kakao/start")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void startKakao(@Valid @RequestBody KakaoStart input, HttpServletRequest request) {
        if (!kakao.enabled()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        if (input.linkCode() != null) invitation.validate(input.linkCode());
        KakaoAuthorizationFlow.begin(request, input.remember(), input.linkCode());
    }

    @PostMapping("/claim")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void claim(@Valid @RequestBody ClaimAccount input) {
        invitation.claim(input.code(), input.email(), input.password());
    }

    @GetMapping("/me")
    SessionUser me(@AuthenticationPrincipal AccountPrincipal principal) {
        return new SessionUser(principal.kakaoOnly() ? "카카오 계정" : principal.getUsername(), principal.kakaoOnly());
    }

    @PostMapping("/password")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void changePassword(@AuthenticationPrincipal AccountPrincipal account, @Valid @RequestBody PasswordChange input,
                        HttpServletRequest request, HttpServletResponse response) {
        lifecycle.changePassword(account, input.currentPassword(), input.newPassword());
        logout(request, response);
    }

    @DeleteMapping("/me")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void delete(@AuthenticationPrincipal AccountPrincipal account, @Valid @RequestBody DeleteAccount input,
                HttpServletRequest request, HttpServletResponse response) {
        if (account.kakaoOnly()) {
            if (!input.confirmKakao() || !KakaoSecurity.recentlyAuthenticated(request, account)) {
                throw new ResponseStatusException(HttpStatus.FORBIDDEN);
            }
            lifecycle.deleteKakao(account);
        } else {
            if (input.currentPassword() == null || input.currentPassword().isBlank()) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            }
            lifecycle.delete(account, input.currentPassword());
        }
        logout(request, response);
    }

    private void logout(HttpServletRequest request, HttpServletResponse response) {
        var authentication = SecurityContextHolder.getContext().getAuthentication();
        rememberedDevices.logout(request, response, authentication);
        new SecurityContextLogoutHandler().logout(request, response, authentication);
    }

    record Registration(
            @NotBlank @Email @Size(max = 254) String email,
            @NotBlank @Size(min = 12, max = 72) String password
    ) {}

    record ClaimAccount(@NotBlank @Size(min = 43, max = 43) String code,
                        @NotBlank @Email @Size(max = 254) String email,
                        @NotBlank @Size(min = 12, max = 72) String password) {}

    record KakaoStart(boolean remember, @Size(max = 43) String linkCode) {}
    record LoginOptions(boolean registrationEnabled, boolean kakaoEnabled) {}
    record SessionUser(String email, boolean kakaoOnly) {}

    record PasswordChange(@NotBlank @Size(max = 72) String currentPassword,
                          @NotBlank @Size(min = 12, max = 72) String newPassword) {}

    record DeleteAccount(@Size(max = 72) String currentPassword, boolean confirmKakao) {}
}
