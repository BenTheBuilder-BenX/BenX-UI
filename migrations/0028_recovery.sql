-- Keep physical pairing identities separate from the durable customer server.
ALTER TABLE servers ADD COLUMN public_host TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_connections ADD COLUMN owner_id TEXT REFERENCES servers(id) ON DELETE CASCADE;
ALTER TABLE agent_connections ADD COLUMN retiring INTEGER NOT NULL DEFAULT 0;
CREATE INDEX agent_owner ON agent_connections(owner_id);
ALTER TABLE standby_copies ADD COLUMN mode TEXT NOT NULL DEFAULT 'cold' CHECK(mode IN ('cold','fallback','balance'));
ALTER TABLE standby_copies ADD COLUMN public_host TEXT NOT NULL DEFAULT '';
ALTER TABLE replacements ADD COLUMN previous_host TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_state ADD COLUMN restore_revision INTEGER NOT NULL DEFAULT 0;
-- The reviewed snapshot is short lived and encrypted with the profile key.
CREATE TABLE import_previews (
  server_id TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
