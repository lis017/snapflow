CREATE TABLE activity_import (
    id INT PRIMARY KEY,
    applied BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE activity_event (
    batch_id INT NOT NULL,
    event_no INT NOT NULL,
    hour_bucket SMALLINT UNSIGNED NOT NULL,
    outcome TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (batch_id, event_no),
    INDEX activity_event_hour_outcome_idx (hour_bucket, outcome),
    CONSTRAINT activity_event_import_fk FOREIGN KEY (batch_id) REFERENCES activity_import(id)
) ENGINE=InnoDB;

CREATE TABLE lab_digit (n SMALLINT NOT NULL PRIMARY KEY);
INSERT INTO lab_digit VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);

DELIMITER //
CREATE PROCEDURE seed_activity()
BEGIN
    DECLARE batch INT DEFAULT 1;
    WHILE batch <= 100 DO
        START TRANSACTION;
        INSERT INTO activity_import(id) VALUES (batch);
        INSERT INTO activity_event(batch_id,event_no,hour_bucket,outcome)
        SELECT batch, seq, MOD(seq + 131 * batch, 720), MOD(FLOOR(seq / 720) + batch, 4)
        FROM (
            SELECT a.n + 10*b.n + 100*c.n + 1000*d.n + 10000*e.n AS seq
            FROM lab_digit a CROSS JOIN lab_digit b CROSS JOIN lab_digit c
            CROSS JOIN lab_digit d CROSS JOIN lab_digit e
        ) AS fixture ORDER BY seq;
        COMMIT;
        SET batch = batch + 1;
    END WHILE;
END//
DELIMITER ;
CALL seed_activity();
DROP PROCEDURE seed_activity;
DROP TABLE lab_digit;
ANALYZE TABLE activity_event;
