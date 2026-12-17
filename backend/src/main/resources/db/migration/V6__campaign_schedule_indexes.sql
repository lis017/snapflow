CREATE INDEX campaign_owner_visit_idx ON campaign (owner_id, visit_date);
CREATE INDEX campaign_owner_review_due_idx ON campaign (owner_id, review_due_date);
CREATE INDEX campaign_owner_reapply_idx ON campaign (owner_id, reapply_date);
