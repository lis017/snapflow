INSERT INTO app_user (id, email, password_hash) VALUES
  (1, 'owner@example.test', 'benchmark'), (2, 'other@example.test', 'benchmark');
INSERT INTO campaign (owner_id, name, status, visit_date, review_due_date, reapply_date)
WITH digits AS (
    SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
    UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
), numbers AS (
    SELECT a.d + 10*b.d + 100*c.d + 1000*d.d + 10000*e.d AS n
    FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e
), dated AS (
    SELECT n, DATE_ADD('2017-01-01', INTERVAL MOD(n*37, 4020) DAY) AS event_date FROM numbers
)
SELECT IF(n < 20000 OR MOD(n,10)<6, 1, 2), RPAD(CONCAT('synthetic-',n), 120, 'x'), 'APPLIED',
       IF(MOD(n,7)=0, NULL, event_date),
       IF(MOD(n,5)=0, NULL, DATE_ADD(event_date, INTERVAL 6 DAY)),
       IF(MOD(n,4)=0, NULL, DATE_ADD(event_date, INTERVAL 40 DAY))
FROM dated ORDER BY n;
ANALYZE TABLE campaign;
SELECT VERSION();
SELECT owner_id, COUNT(*) FROM campaign GROUP BY owner_id;
