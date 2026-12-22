package com.aiworkscheduler.account;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.oauth2.client.registration.ClientRegistration;
import org.springframework.security.oauth2.core.AuthorizationGrantType;
import org.springframework.security.oauth2.core.ClientAuthenticationMethod;
import org.springframework.stereotype.Component;

import java.net.URI;

@Component
class KakaoLoginSettings {
    private final ClientRegistration registration;

    KakaoLoginSettings(@Value("${KAKAO_CLIENT_ID:}") String clientId,
                       @Value("${KAKAO_CLIENT_SECRET:}") String clientSecret,
                       @Value("${KAKAO_REDIRECT_URI:}") String redirectUri,
                       @Value("${KAKAO_AUTHORIZE_URI:https://kauth.kakao.com/oauth/authorize}") String authorizeUri,
                       @Value("${KAKAO_TOKEN_URI:https://kauth.kakao.com/oauth/token}") String tokenUri,
                       @Value("${KAKAO_USER_INFO_URI:https://kapi.kakao.com/v2/user/me}") String userInfoUri) {
        if (clientId.isBlank() && clientSecret.isBlank() && redirectUri.isBlank()) {
            registration = null;
            return;
        }
        if (clientId.isBlank() || clientSecret.isBlank() || redirectUri.isBlank()) {
            throw new IllegalArgumentException("Kakao client ID, client secret and redirect URI must be configured together");
        }
        URI callback = URI.create(redirectUri);
        boolean localhost = "localhost".equals(callback.getHost()) || "127.0.0.1".equals(callback.getHost());
        if (callback.getHost() == null || callback.getUserInfo() != null
                || callback.getQuery() != null || callback.getFragment() != null
                || !"/login/oauth2/code/kakao".equals(callback.getPath())
                || !("https".equals(callback.getScheme()) || localhost && "http".equals(callback.getScheme()))) {
            throw new IllegalArgumentException("Invalid Kakao callback URL");
        }
        registration = ClientRegistration.withRegistrationId("kakao")
                .clientName("Kakao").clientId(clientId).clientSecret(clientSecret)
                .clientAuthenticationMethod(ClientAuthenticationMethod.CLIENT_SECRET_POST)
                .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
                .redirectUri(redirectUri).authorizationUri(authorizeUri).tokenUri(tokenUri)
                .userInfoUri(userInfoUri).userNameAttributeName("id").build();
    }

    boolean enabled() {
        return registration != null;
    }

    ClientRegistration registration() {
        return registration;
    }
}
