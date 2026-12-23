-- Production only, after 001.sql and approval. No clients or payment attempts may exist.
BEGIN;
LOCK TABLE ixp.settings, ixp.clients, ixp.orders, ixp.events IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ixp.clients) OR EXISTS (SELECT 1 FROM ixp.orders)
    OR EXISTS (SELECT 1 FROM ixp.events)
    OR NOT EXISTS (SELECT 1 FROM ixp.settings WHERE mode='sandbox' AND revision=0 AND credentials IS NULL)
  THEN RAISE EXCEPTION 'Live initialization requires a pristine ixp installation'; END IF;
END $$;
UPDATE ixp.settings SET mode='live', revision=revision+1, tested_at=NULL;
ALTER TABLE ixp.settings ADD CONSTRAINT live_only CHECK (mode='live' AND credentials IS NULL);
CREATE TABLE ixp.live_gate (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  sales_open boolean NOT NULL DEFAULT false,
  pilot_client text REFERENCES ixp.clients(id),
  pilot_order varchar(20) CHECK(pilot_order ~ '^[1-9][0-9]{0,19}$'),
  pilot_amount integer CHECK(pilot_amount BETWEEN 1 AND 100000000),
  pilot_currency char(3) CHECK(pilot_currency ~ '^[A-Z]{3}$'),
  pilot_until timestamptz,
  CHECK (num_nonnulls(pilot_client,pilot_order,pilot_amount,pilot_currency,pilot_until) IN (0,5)),
  CHECK (NOT sales_open OR pilot_client IS NOT NULL)
);
INSERT INTO ixp.live_gate DEFAULT VALUES;
REVOKE ALL ON ixp.live_gate FROM PUBLIC;
COMMIT;
