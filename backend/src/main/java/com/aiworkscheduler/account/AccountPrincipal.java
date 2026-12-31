package com.aiworkscheduler.account;

import org.springframework.security.core.authority.AuthorityUtils;
import org.springframework.security.core.userdetails.User;

public final class AccountPrincipal extends User {

    static final String INTERNAL_DOMAIN = "@kakao.snapflow.invalid";
    private final long id;
    private final long credentialVersion;
    private final boolean kakaoOnly;

    AccountPrincipal(long id, String email, String hash, long credentialVersion, boolean kakaoOnly) {
        super(email, hash, AuthorityUtils.createAuthorityList("ROLE_USER"));
        this.id = id;
        this.credentialVersion = credentialVersion;
        this.kakaoOnly = kakaoOnly;
    }

    public long id() {
        return id;
    }

    public boolean kakaoOnly() {
        return kakaoOnly;
    }

    long credentialVersion() {
        return credentialVersion;
    }
}
