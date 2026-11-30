-- New-browser notices only remember whether this browser has signed in to an
-- account. The opaque marker is not a credential and never identifies a user.
CREATE TABLE browser_notice_marker (
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  markerHash TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  -- Set when the new-browser audit event is written. Two requests racing to
  -- create the same marker share one row, so only the first writes the event.
  notifiedAt INTEGER,
  PRIMARY KEY (userId, markerHash)
);
CREATE INDEX browser_notice_marker_expiry ON browser_notice_marker(expiresAt);
-- Links a login to the browser marker it was issued with, so a remote kick can
-- invalidate exactly that browser's marker. Never returned to clients.
ALTER TABLE session ADD COLUMN browserNoticeMarker TEXT;
CREATE INDEX session_browser_notice_marker ON session(browserNoticeMarker);
