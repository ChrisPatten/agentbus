-- BlueBubbles group chats (E107).
-- bluebubbles_groups: one row per group chat the adapter has admitted a message
-- from. `topic` is the stable `thread:<hash>` conversation topic derived from the
-- chat guid; outbound sends to that topic resolve back to `chat_guid`.
-- `owner_contact` is the contact whose conversation the group is: the inviter
-- present at the first message, else the contact who wrote first. Kept for life.
CREATE TABLE IF NOT EXISTS bluebubbles_groups (
  adapter_id    TEXT NOT NULL,
  topic         TEXT NOT NULL,
  chat_guid     TEXT NOT NULL,
  owner_contact TEXT NOT NULL,
  display_name  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (adapter_id, topic)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bluebubbles_groups_guid ON bluebubbles_groups(adapter_id, chat_guid);
