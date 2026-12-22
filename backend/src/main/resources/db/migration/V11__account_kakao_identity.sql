CREATE TABLE account_kakao_identity (
    account_id BIGINT PRIMARY KEY,
    kakao_user_id VARCHAR(32) NOT NULL UNIQUE,
    CONSTRAINT account_kakao_owner_fk FOREIGN KEY (account_id) REFERENCES app_user (id) ON DELETE CASCADE
);
