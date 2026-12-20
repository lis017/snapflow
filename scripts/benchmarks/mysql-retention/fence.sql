CREATE TABLE IF NOT EXISTS archive_retention_policy (
    id TINYINT PRIMARY KEY CHECK (id=1),
    min_day SMALLINT UNSIGNED NOT NULL
) ENGINE=InnoDB;
INSERT INTO archive_retention_policy(id,min_day) VALUES (1,0)
ON DUPLICATE KEY UPDATE id=archive_retention_policy.id;

CREATE OR REPLACE VIEW archive_retained AS
SELECT e.event_day,e.event_no,e.outcome
FROM archive_event e CROSS JOIN archive_retention_policy p
WHERE p.id=1 AND e.event_day>=p.min_day;

DELIMITER //
CREATE TRIGGER IF NOT EXISTS archive_retention_fence BEFORE INSERT ON archive_event
FOR EACH ROW
BEGIN
    DECLARE cutoff SMALLINT UNSIGNED;
    SELECT min_day INTO cutoff FROM archive_retention_policy WHERE id=1 FOR SHARE;
    IF cutoff IS NULL OR NEW.event_day < cutoff THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Event day is outside retention';
    END IF;
END//
DELIMITER ;
