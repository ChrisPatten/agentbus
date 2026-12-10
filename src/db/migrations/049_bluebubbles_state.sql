-- BlueBubbles iMessage adapter (E106).
-- bluebubbles_messages: every inbound message guid the adapter has seen, so a
-- redelivered webhook never produces a second envelope, and the chat each one
-- belongs to (react_to_message needs the chat guid). Pruned after 14 days.
CREATE TABLE IF NOT EXISTS bluebubbles_messages (
  adapter_id TEXT NOT NULL,
  guid       TEXT NOT NULL,
  chat_guid  TEXT,
  seen_at    TEXT NOT NULL,
  PRIMARY KEY (adapter_id, guid)
);
CREATE INDEX IF NOT EXISTS idx_bluebubbles_messages_seen ON bluebubbles_messages(seen_at);

-- bluebubbles_chats: the chat guid last used with each contact, so a send to
-- the contact goes to the thread they wrote from (phone vs. email handle).
CREATE TABLE IF NOT EXISTS bluebubbles_chats (
  adapter_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  chat_guid  TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (adapter_id, contact_id)
);
