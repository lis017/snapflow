ALTER TABLE app_user ADD COLUMN email_reminders BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE email_reminder (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    campaign_id BIGINT NOT NULL,
    recipient VARCHAR(254) NOT NULL,
    kind VARCHAR(12) NOT NULL,
    event_date DATE NOT NULL,
    scheduled_at BIGINT NOT NULL,
    next_attempt_at BIGINT NOT NULL,
    delivery_key CHAR(36) NOT NULL UNIQUE,
    campaign_name VARCHAR(150) NOT NULL,
    state VARCHAR(12) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    CONSTRAINT reminder_campaign_fk FOREIGN KEY (campaign_id) REFERENCES campaign (id),
    CONSTRAINT reminder_one_per_date UNIQUE (campaign_id, kind, event_date)
);
CREATE INDEX reminder_due_idx ON email_reminder (state, next_attempt_at, id);
CREATE INDEX reminder_recipient_idx ON email_reminder (recipient, state);
