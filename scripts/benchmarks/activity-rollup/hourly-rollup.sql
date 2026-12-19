CREATE TABLE activity_hour (
    hour_bucket SMALLINT UNSIGNED NOT NULL,
    outcome TINYINT UNSIGNED NOT NULL,
    event_count BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (hour_bucket, outcome)
) ENGINE=InnoDB;

CREATE VIEW activity_rollup_progress AS
SELECT COALESCE(SUM(applied), 0) AS applied_batches, COALESCE(SUM(NOT applied), 0) AS pending_batches
FROM activity_import;

DELIMITER //
CREATE PROCEDURE apply_activity_batch(IN batch INT)
apply_one: BEGIN
    DECLARE applied_already BOOLEAN DEFAULT NULL;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    SELECT applied INTO applied_already FROM activity_import WHERE id = batch FOR UPDATE;
    IF applied_already IS NULL THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'The activity batch is not committed';
    END IF;
    IF applied_already THEN
        COMMIT;
        LEAVE apply_one;
    END IF;

    INSERT INTO activity_hour(hour_bucket, outcome, event_count)
    SELECT added.hour_bucket, added.outcome, added.increment_by
    FROM (
        SELECT hour_bucket, outcome, COUNT(*) AS increment_by FROM activity_event
        WHERE batch_id = batch
        GROUP BY hour_bucket, outcome
    ) AS added
    ORDER BY added.hour_bucket, added.outcome
    ON DUPLICATE KEY UPDATE event_count = activity_hour.event_count + added.increment_by;

    UPDATE activity_import SET applied = TRUE WHERE id = batch;
    COMMIT;
END//
DELIMITER ;
