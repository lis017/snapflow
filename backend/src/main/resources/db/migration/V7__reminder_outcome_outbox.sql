CREATE TABLE reminder_outbox (
    id CHAR(36) PRIMARY KEY,
    kind VARCHAR(32) NOT NULL,
    reason VARCHAR(32) NOT NULL,
    attempt INT NOT NULL,
    occurred_at BIGINT NOT NULL,
    published_at BIGINT
);
CREATE INDEX idx_reminder_outbox_pending ON reminder_outbox (published_at, occurred_at, id);

CREATE TABLE reminder_event_receipt (
    event_id CHAR(36) PRIMARY KEY
);
