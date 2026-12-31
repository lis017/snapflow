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

import java.security.Principal;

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
    private final KakaoAccounts kakaoAccounts;
    private final boolean publicKakaoSignup;

    AccountController(JdbcClient jdbc, PasswordEncoder passwords, AccountLifecycle lifecycle,
                      AccountInvitation invitation, RememberedDevices rememberedDevices, KakaoLoginSettings kakao,
                      KakaoAccounts kakaoAccounts,
                      @Value("${account.registration.enabled:true}") boolean registrationEnabled,
                      @Value("${account.kakao.signup.enabled:${account.registration.enabled:true}}")
                      boolean publicKakaoSignup) {
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.lifecycle = lifecycle;
        this.invitation = invitation;
        this.rememberedDevices = rememberedDevices;
        this.registrationEnabled = registrationEnabled;
        this.kakao = kakao;
        this.kakaoAccounts = kakaoAccounts;
        this.publicKakaoSignup = publicKakaoSignup;
    }

    @GetMapping("/csrf")
    CsrfToken csrf(CsrfToken token) {
        return token;
    }

    @PostMapping("/register")
    @ResponseStatus(HttpStatus.CREATED)
    void register(@Valid @RequestBody Registration request) {
        AccountLifecycle.validatePasswordBytes(request.password());
        String email = AccountConfig.normalizeEmail(request.email());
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

    @PostMapping("/kakao/signup")
    @ResponseStatus(HttpStatus.CREATED)
    KakaoSignup registerKakao(@Valid @RequestBody KakaoRegistration input, HttpServletRequest request) {
        if (!kakao.enabled() || !publicKakaoSignup) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        var signup = KakaoAuthorizationFlow.claimSignup(request, input.nonce());
        if (signup == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        try {
            kakaoAccounts.register(signup.subject(), input.email(), input.password());
        } catch (RuntimeException failure) {
            signup.release();
            throw failure;
        }
        return new KakaoSignup(signup.remember());
    }

    @PostMapping("/claim")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void claim(@Valid @RequestBody ClaimAccount input) {
        invitation.claim(input.code(), input.email(), input.password());
    }

    @GetMapping("/me")
    SessionUser me(Principal principal) {
        return new SessionUser(principal.getName());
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
        lifecycle.delete(account, input.currentPassword());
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
    record KakaoRegistration(@NotBlank @Size(min = 36, max = 36) String nonce,
                             @NotBlank @Email @Size(max = 254) String email,
                             @NotBlank @Size(min = 12, max = 72) String password) {}
    record KakaoSignup(boolean remember) {}
    record LoginOptions(boolean registrationEnabled, boolean kakaoEnabled) {}
    record SessionUser(String email) {}

    record PasswordChange(@NotBlank @Size(max = 72) String currentPassword,
                          @NotBlank @Size(min = 12, max = 72) String newPassword) {}

    record DeleteAccount(@NotBlank @Size(max = 72) String currentPassword) {}
}
