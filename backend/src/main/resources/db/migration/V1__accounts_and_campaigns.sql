CREATE TABLE app_user (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(254) NOT NULL UNIQUE,
    password_hash VARCHAR(100) NOT NULL
);

CREATE TABLE campaign (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    name VARCHAR(150) NOT NULL,
    status VARCHAR(24) NOT NULL,
    visit_date DATE,
    review_due_date DATE,
    reapply_date DATE,
    CONSTRAINT campaign_owner_fk FOREIGN KEY (owner_id) REFERENCES app_user (id),
    CONSTRAINT campaign_status_check CHECK (status IN ('APPLIED', 'SELECTED', 'VISITED', 'REVIEW_COMPLETED'))
);
CREATE INDEX campaign_owner_idx ON campaign (owner_id, id);
