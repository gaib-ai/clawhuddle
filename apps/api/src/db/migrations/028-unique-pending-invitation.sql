-- Deduplicate any pre-existing duplicate pending invitations per (org_id, lower(email)),
-- keeping the newest row and expiring older duplicates, then enforce uniqueness at DB level.
UPDATE invitations
SET status = 'expired'
WHERE status = 'pending'
  AND id NOT IN (
    SELECT id FROM (
      SELECT id,
             ROW_NUMBER() OVER (
               PARTITION BY org_id, LOWER(email)
               ORDER BY created_at DESC, rowid DESC
             ) AS rn
      FROM invitations
      WHERE status = 'pending'
    )
    WHERE rn = 1
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_org_email_pending
  ON invitations(org_id, LOWER(email))
  WHERE status = 'pending';
