package com.aiworkscheduler.account;

import org.springframework.security.core.authority.AuthorityUtils;
import org.springframework.security.core.userdetails.User;

public final class AccountPrincipal extends User {

    private final long id;
    private final long credentialVersion;

    AccountPrincipal(long id, String email, String hash, long credentialVersion) {
        super(email, hash, AuthorityUtils.createAuthorityList("ROLE_USER"));
        this.id = id;
        this.credentialVersion = credentialVersion;
    }

    public long id() {
        return id;
    }

    long credentialVersion() {
        return credentialVersion;
    }
}
