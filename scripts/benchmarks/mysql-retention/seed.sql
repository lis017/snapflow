CREATE TABLE archive_event (
    event_day SMALLINT UNSIGNED NOT NULL,
    event_no INT UNSIGNED NOT NULL,
    outcome TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (event_day,event_no)
) ENGINE=InnoDB PARTITION BY RANGE(event_day) (
    PARTITION p00 VALUES LESS THAN (1), PARTITION p01 VALUES LESS THAN (2),
    PARTITION p02 VALUES LESS THAN (3), PARTITION p03 VALUES LESS THAN (4),
    PARTITION p04 VALUES LESS THAN (5), PARTITION p05 VALUES LESS THAN (6),
    PARTITION p06 VALUES LESS THAN (7), PARTITION p07 VALUES LESS THAN (8),
    PARTITION p08 VALUES LESS THAN (9), PARTITION p09 VALUES LESS THAN (10),
    PARTITION p_future VALUES LESS THAN MAXVALUE
);

CREATE TABLE lab_digit (n INT UNSIGNED PRIMARY KEY);
INSERT INTO lab_digit VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
CREATE TABLE lab_sequence (n INT UNSIGNED PRIMARY KEY);
INSERT INTO lab_sequence
SELECT a.n+10*b.n+100*c.n+1000*d.n+10000*e.n
FROM lab_digit a CROSS JOIN lab_digit b CROSS JOIN lab_digit c CROSS JOIN lab_digit d CROSS JOIN lab_digit e;
DROP TABLE lab_digit;

DELIMITER //
CREATE PROCEDURE seed_day(IN target_day INT)
BEGIN
    DECLARE offset_no INT DEFAULT 0;
    WHILE offset_no < 10000000 DO
        INSERT INTO archive_event(event_day,event_no,outcome)
        SELECT target_day, n+offset_no, MOD(n+offset_no,4) FROM lab_sequence ORDER BY n;
        SET offset_no=offset_no+100000;
    END WHILE;
END//
DELIMITER ;
CALL seed_day(0);
CALL seed_day(1);
CALL seed_day(2);
CALL seed_day(3);
CALL seed_day(4);
CALL seed_day(5);
CALL seed_day(6);
CALL seed_day(7);
CALL seed_day(8);
CALL seed_day(9);
