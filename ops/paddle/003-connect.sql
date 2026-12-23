-- Apply once after 001.sql on the intended database. Production also uses 002-live.sql.
-- No edits to existing clients, credentials, orders, settings or payment permissions.
BEGIN;
CREATE TABLE ixp.connection_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  origin text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('live','sandbox')),
  category text NOT NULL,
  descriptions jsonb NOT NULL CHECK (jsonb_typeof(descriptions)='array' AND jsonb_array_length(descriptions)>0),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  revoked_at timestamptz,
  consumed_at timestamptz,
  client_id text UNIQUE REFERENCES ixp.clients(id),
  site_url text,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '15 minutes'),
  CHECK (num_nonnulls(consumed_at, client_id, site_url) IN (0,3)),
  CHECK (consumed_at IS NULL OR (revoked_at IS NULL AND consumed_at < expires_at))
);
REVOKE ALL ON ixp.connection_keys FROM PUBLIC;
-- A replacement cancels its predecessor. A successful registration reserves the origin.
CREATE UNIQUE INDEX connection_origin ON ixp.connection_keys(origin) WHERE revoked_at IS NULL;
CREATE INDEX pending_connections ON ixp.connection_keys(expires_at)
 WHERE revoked_at IS NULL AND consumed_at IS NULL;
COMMIT;
