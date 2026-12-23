-- Run once with psql -v ON_ERROR_STOP=1. A name collision aborts the whole migration.
BEGIN;
CREATE SCHEMA ixp;
REVOKE ALL ON SCHEMA ixp FROM PUBLIC;
CREATE TABLE ixp.settings (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 mode text NOT NULL DEFAULT 'sandbox' CHECK(mode IN ('sandbox','live')),
 credentials text, revision integer NOT NULL DEFAULT 0, tested_at timestamptz
);
INSERT INTO ixp.settings DEFAULT VALUES;
CREATE TABLE ixp.clients (
 id varchar(64) PRIMARY KEY, name text NOT NULL, origin text NOT NULL, callback text NOT NULL,
 category text NOT NULL, descriptions jsonb NOT NULL, secret text NOT NULL, secret_tag text UNIQUE NOT NULL,
 active boolean NOT NULL, connected timestamptz, revision integer NOT NULL DEFAULT 1
);
CREATE TABLE ixp.nonces (
 client text REFERENCES ixp.clients(id), nonce char(32), expires timestamptz NOT NULL,
 PRIMARY KEY(client,nonce)
);
CREATE INDEX nonce_expiry ON ixp.nonces(expires);
CREATE TABLE ixp.limits (bucket text, minute bigint, hits integer NOT NULL, PRIMARY KEY(minute,bucket));
CREATE TABLE ixp.orders (
 id integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) PRIMARY KEY,
 client text NOT NULL REFERENCES ixp.clients(id), client_order varchar(20) NOT NULL,
 mode text NOT NULL CHECK(mode IN ('sandbox','live')), fingerprint text NOT NULL,
 amount integer NOT NULL CHECK(amount BETWEEN 1 AND 100000000), currency char(3) NOT NULL,
 items jsonb NOT NULL, urls text NOT NULL,
 txn text UNIQUE, invoice text, checkout text, price_refs text, totals jsonb, paddle_status text,
 state text NOT NULL DEFAULT 'creating' CHECK(state IN ('creating','pending','failed','processing','completed','review','canceled')),
 verified timestamptz, delivered timestamptz, attempts integer NOT NULL DEFAULT 0,
 note text, due timestamptz, lease uuid, lease_until timestamptz,
 created timestamptz NOT NULL DEFAULT now(), updated timestamptz NOT NULL DEFAULT now(),
 UNIQUE(client,client_order), CHECK(delivered IS NULL OR verified IS NOT NULL)
);
CREATE INDEX jobs ON ixp.orders(mode,due) WHERE due IS NOT NULL;
CREATE INDEX order_state ON ixp.orders(mode,state,created DESC);
CREATE INDEX order_date ON ixp.orders(created DESC);
CREATE INDEX volume ON ixp.orders(mode,currency) WHERE verified IS NOT NULL;
CREATE TABLE ixp.events (
 id text PRIMARY KEY, mode text NOT NULL, txn text NOT NULL, kind text NOT NULL,
 occurred timestamptz NOT NULL, received timestamptz NOT NULL DEFAULT now(),
 adjustment text, action text, status text, amount text, currency text
);
CREATE INDEX event_log ON ixp.events(txn,occurred DESC);
CREATE TABLE ixp.attempts (
 order_id integer REFERENCES ixp.orders(id), n integer, started timestamptz NOT NULL DEFAULT now(),
 result text NOT NULL DEFAULT 'In flight or acknowledgment unknown', PRIMARY KEY(order_id,n)
);
CREATE TABLE ixp.history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id integer REFERENCES ixp.orders(id),
 at timestamptz NOT NULL DEFAULT now(), state text NOT NULL, note text
);
CREATE INDEX order_history ON ixp.history(order_id,id DESC);
CREATE FUNCTION ixp.track() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.updated = clock_timestamp();
 IF TG_OP='INSERT' OR (OLD.state,OLD.note,OLD.delivered) IS DISTINCT FROM (NEW.state,NEW.note,NEW.delivered) THEN
   INSERT INTO ixp.history(order_id,state,note) VALUES(NEW.id,NEW.state,NEW.note);
 END IF;
 RETURN NEW;
END $$;
-- AFTER INSERT ensures the referenced order exists.
CREATE TRIGGER added AFTER INSERT ON ixp.orders FOR EACH ROW EXECUTE FUNCTION ixp.track();
CREATE TRIGGER changed BEFORE UPDATE ON ixp.orders FOR EACH ROW EXECUTE FUNCTION ixp.track();
COMMIT;
