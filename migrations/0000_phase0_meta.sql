CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE SCHEMA IF NOT EXISTS opc;

CREATE OR REPLACE FUNCTION opc.protect_immutable_fact()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'immutable fact cannot be modified or deleted';
END;
$$;

CREATE TABLE IF NOT EXISTS opc.phase0_fact_canary (
  company_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  note text NOT NULL,
  embedding vector(3),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DROP TRIGGER IF EXISTS trg_phase0_fact_canary_immutable ON opc.phase0_fact_canary;
CREATE TRIGGER trg_phase0_fact_canary_immutable
  BEFORE UPDATE OR DELETE ON opc.phase0_fact_canary
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
