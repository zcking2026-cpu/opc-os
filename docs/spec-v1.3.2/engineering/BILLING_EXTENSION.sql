-- Design fixture: install once after CORE_SCHEMA.sql on PostgreSQL 15+.
BEGIN;
SET LOCAL search_path = opc, pg_catalog;
CREATE TABLE billing_unit (
  unit text PRIMARY KEY, currency text, decimal_places smallint NOT NULL CHECK(decimal_places BETWEEN 0 AND 18),
  CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$')
);
INSERT INTO billing_unit VALUES ('micro-USD','USD',6),('micro-EUR','EUR',6),('token',NULL,0),('request',NULL,0),('gpu-second',NULL,0);
CREATE TRIGGER immutable_unit BEFORE UPDATE OR DELETE ON billing_unit FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
ALTER TABLE budget_account ADD FOREIGN KEY(unit) REFERENCES billing_unit,
  ADD COLUMN status text NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','CLOSING','CLOSED')),
  ADD UNIQUE(company_id,id,unit);
ALTER TABLE provider_fact_inbox ADD FOREIGN KEY(verified_unit) REFERENCES billing_unit;
ALTER TABLE provider_fact_inbox DROP CONSTRAINT provider_fact_inbox_check1,
  ADD CONSTRAINT verified_billing_payload CHECK (fact_kind <> 'usage' OR COALESCE((
    jsonb_typeof(payload)='object' AND jsonb_typeof(payload->'amount')='number'
    AND (payload->>'amount') ~ '^-?[0-9]+$' AND jsonb_typeof(payload->'unit')='string'
    AND CASE COALESCE(payload->>'billing_kind','line')
      WHEN 'line' THEN (verified_amount>=0 AND NOT payload ? 'correction_of_bill_line') OR
        (verified_amount<0 AND jsonb_typeof(payload->'correction_of_bill_line')='string' AND verified_original_key<>'' AND verified_original_key<>fact_key)
      WHEN 'sealed_bucket' THEN verified_amount>=0 AND NOT payload ? 'correction_of_bill_line'
        AND jsonb_typeof(payload->'seal_ref')='string' AND btrim(payload->>'seal_ref')<>''
        AND (payload->>'period_end')::timestamptz > (payload->>'period_start')::timestamptz
      WHEN 'account_credit' THEN verified_amount<0 AND NOT payload ? 'correction_of_bill_line'
      ELSE false END),false));
ALTER TABLE usage_entry ADD COLUMN account_credit boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT usage_entry_check, ADD CHECK(CASE WHEN account_credit THEN amount<0 AND correction_of IS NULL
    ELSE (amount<0)=(correction_of IS NOT NULL) END);
CREATE FUNCTION check_credit_kind() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
  IF NEW.account_credit IS DISTINCT FROM (SELECT COALESCE(payload->>'billing_kind','line')='account_credit'
      FROM provider_fact_inbox WHERE company_id=NEW.company_id AND id=NEW.fact_id) THEN
    RAISE EXCEPTION 'credit kind differs from evidence' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_credit_kind BEFORE INSERT ON usage_entry FOR EACH ROW EXECUTE FUNCTION check_credit_kind();
CREATE OR REPLACE FUNCTION verify_bill_total() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE bill_id uuid; total numeric; lines bigint; bill usage_entry%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='usage_entry' THEN bill_id:=NEW.id; ELSE bill_id:=NEW.usage_id; END IF;
  SELECT * INTO STRICT bill FROM usage_entry WHERE company_id=NEW.company_id AND id=bill_id;
  SELECT count(*),sum(funded_amount::numeric+overage_amount) INTO lines,total FROM usage_allocation
    WHERE company_id=NEW.company_id AND usage_id=bill_id;
  IF (bill.account_credit AND lines<>0) OR (NOT bill.account_credit AND
      (lines=0 OR total<>bill.amount OR (bill.amount=0 AND lines<>1))) THEN
    RAISE EXCEPTION 'bill allocation total mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
-- Nested updates originate in the core refund trigger; runtime roles cannot install triggers.
CREATE FUNCTION protect_allocation() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE df numeric; dx numeric;
BEGIN
  IF TG_OP='UPDATE' AND pg_trigger_depth()=2 AND OLD.original_allocation_id IS NULL AND
     (to_jsonb(NEW)-'refunded_funded'-'refunded_overage')=(to_jsonb(OLD)-'refunded_funded'-'refunded_overage') THEN
    df:=NEW.refunded_funded::numeric-OLD.refunded_funded;
    dx:=NEW.refunded_overage::numeric-OLD.refunded_overage;
    IF df>=0 AND dx>=0 AND df+dx>0 AND dx=least(df+dx,OLD.overage_amount-OLD.refunded_overage) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'immutable allocation or invalid refund order' USING ERRCODE='23514';
END $$;
CREATE TRIGGER protect_allocation BEFORE UPDATE OR DELETE ON usage_allocation FOR EACH ROW EXECUTE FUNCTION protect_allocation();
-- Insert splits before mutating the locked reservation and line projections.
CREATE FUNCTION verify_positive_split() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE coverage numeric;
BEGIN
  IF NEW.original_allocation_id IS NULL THEN
    SELECT CASE WHEN e.closed THEN 0 ELSE r.held::numeric+r.risk+e.free END INTO STRICT coverage
      FROM reservation r JOIN envelope e ON (e.company_id,e.id)=(r.company_id,r.envelope_id)
      WHERE (r.company_id,r.id)=(NEW.company_id,NEW.reservation_id) FOR UPDATE OF e,r;
    IF NEW.funded_amount<>least(coverage,NEW.funded_amount::numeric+NEW.overage_amount) THEN
      RAISE EXCEPTION 'invalid funded split' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER verify_positive_split AFTER INSERT ON usage_allocation FOR EACH ROW EXECUTE FUNCTION verify_positive_split();
REVOKE ALL ON usage_allocation,usage_entry,provider_fact_inbox FROM PUBLIC;
REVOKE CREATE ON SCHEMA opc FROM PUBLIC;
CREATE TABLE pending_bill_scope (
  company_id uuid NOT NULL, fact_id uuid NOT NULL, account_id uuid NOT NULL, unit text NOT NULL,
  reservation_id uuid, evidence_ref text NOT NULL CHECK(btrim(evidence_ref)<>''), PRIMARY KEY(company_id,fact_id),
  UNIQUE(company_id,reservation_id), FOREIGN KEY(company_id,fact_id) REFERENCES provider_fact_inbox(company_id,id),
  FOREIGN KEY(company_id,account_id,unit) REFERENCES budget_account(company_id,id,unit),
  FOREIGN KEY(company_id,reservation_id) REFERENCES reservation(company_id,id)
);
CREATE VIEW pending_bill_exposure WITH (security_invoker=true) AS
SELECT f.company_id,f.id AS fact_id,f.verified_unit AS unit,s.account_id,
  f.verified_amount - least(f.verified_amount,COALESCE(r.held+r.risk,0)) AS uncovered
FROM provider_fact_inbox f LEFT JOIN pending_bill_scope s ON (s.company_id,s.fact_id,s.unit)=(f.company_id,f.id,f.verified_unit)
LEFT JOIN reservation r ON (r.company_id,r.id)=(s.company_id,s.reservation_id) AND EXISTS
  (SELECT 1 FROM envelope e WHERE (e.company_id,e.id,e.account_id)=(r.company_id,r.envelope_id,s.account_id))
WHERE f.fact_kind='usage' AND f.state='PENDING_REVIEW' AND f.verified_amount>0;
-- Authorization adjustment only. Posted fees stay in the original period's ledger.
CREATE TABLE period_adjustment (
  company_id uuid NOT NULL, allocation_id uuid NOT NULL, target_account_id uuid NOT NULL,
  unit text NOT NULL, debit bigint NOT NULL, evidence_ref text NOT NULL CHECK(btrim(evidence_ref)<>''),
  PRIMARY KEY(company_id,allocation_id),
  FOREIGN KEY(company_id,allocation_id) REFERENCES usage_allocation(company_id,id),
  FOREIGN KEY(company_id,target_account_id,unit) REFERENCES budget_account(company_id,id,unit)
);
CREATE FUNCTION check_period_adjustment() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE part usage_allocation%ROWTYPE; src budget_account%ROWTYPE; dest budget_account%ROWTYPE; original_debit bigint; original_target uuid; prior numeric;
BEGIN
  SELECT * INTO STRICT part FROM usage_allocation WHERE (company_id,id)=(NEW.company_id,NEW.allocation_id);
  SELECT a.* INTO STRICT src FROM reservation r JOIN envelope e ON (e.company_id,e.id)=(r.company_id,r.envelope_id)
    JOIN budget_account a ON (a.company_id,a.id)=(e.company_id,e.account_id)
    WHERE (r.company_id,r.id)=(NEW.company_id,part.reservation_id);
  SELECT * INTO STRICT dest FROM budget_account WHERE (company_id,id)=(NEW.company_id,NEW.target_account_id);
  IF src.status<>'CLOSED' OR dest.status<>'OPEN' OR src.period_end>dest.period_start OR src.unit<>NEW.unit OR
     NOT (dest.period_start<=now() AND now()<dest.period_end) THEN RAISE EXCEPTION 'invalid carry period' USING ERRCODE='23514'; END IF;
  IF part.original_allocation_id IS NULL THEN
    IF NEW.debit<>part.funded_amount::numeric+part.overage_amount THEN RAISE EXCEPTION 'wrong debit' USING ERRCODE='23514'; END IF;
  ELSE
    -- Serialize on the positive carry; a refund of an uncarried charge is an old-period correction only.
    SELECT debit,target_account_id INTO STRICT original_debit,original_target FROM period_adjustment WHERE company_id=NEW.company_id AND allocation_id=part.original_allocation_id FOR UPDATE;
    IF NEW.target_account_id<>original_target THEN RAISE EXCEPTION 'refund target differs from original debit' USING ERRCODE='23514'; END IF;
    SELECT COALESCE(-sum(p.debit),0) INTO prior FROM period_adjustment p JOIN usage_allocation a
      ON (a.company_id,a.id)=(p.company_id,p.allocation_id) WHERE a.company_id=NEW.company_id AND a.original_allocation_id=part.original_allocation_id;
    IF NEW.debit<>-least(-(part.funded_amount::numeric+part.overage_amount),original_debit-prior) THEN
      RAISE EXCEPTION 'wrong carry reversal' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_period_adjustment BEFORE INSERT ON period_adjustment FOR EACH ROW EXECUTE FUNCTION check_period_adjustment();
CREATE TRIGGER immutable_period_adjustment BEFORE UPDATE OR DELETE ON period_adjustment FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TABLE reservation_finalization (
  company_id uuid NOT NULL, reservation_id uuid NOT NULL, evidence_ref text NOT NULL CHECK(btrim(evidence_ref)<>''),
  reason text NOT NULL CHECK(reason IN ('complete','verified_no_charge')), released_held bigint NOT NULL CHECK(released_held>=0),
  released_risk bigint NOT NULL CHECK(released_risk>=0), finalized_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,reservation_id), FOREIGN KEY(company_id,reservation_id) REFERENCES reservation(company_id,id)
);
-- Caller holds company guard, checks evidence/scope/CAS and writes audit + receipt + outbox.
-- AFTER INSERT ensures ON CONFLICT DO NOTHING does not release anything twice.
CREATE FUNCTION apply_finalization() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE r reservation%ROWTYPE;
BEGIN
  SELECT * INTO STRICT r FROM reservation WHERE (company_id,id)=(NEW.company_id,NEW.reservation_id) FOR UPDATE;
  IF (r.held,r.risk) IS DISTINCT FROM (NEW.released_held,NEW.released_risk) OR EXISTS
    (SELECT 1 FROM pending_bill_scope s JOIN provider_fact_inbox f ON (f.company_id,f.id)=(s.company_id,s.fact_id)
     WHERE (s.company_id,s.reservation_id)=(NEW.company_id,r.id) AND f.state='PENDING_REVIEW') THEN
    RAISE EXCEPTION 'reservation not ready to finalize' USING ERRCODE='23514'; END IF;
  UPDATE envelope SET held=held-r.held,risk=risk-r.risk,free=free+r.held+r.risk,version=version+1
    WHERE (company_id,id)=(NEW.company_id,r.envelope_id);
  UPDATE reservation SET held=0,risk=0,status=CASE WHEN EXISTS(SELECT 1 FROM usage_allocation
    WHERE (company_id,reservation_id)=(NEW.company_id,r.id)) THEN 'SETTLED' ELSE 'RELEASED' END,version=version+1
    WHERE (company_id,id)=(NEW.company_id,r.id);
  RETURN NULL;
END $$;
CREATE TRIGGER release_finalized AFTER INSERT ON reservation_finalization FOR EACH ROW EXECUTE FUNCTION apply_finalization();
CREATE TRIGGER immutable_finalization BEFORE UPDATE OR DELETE ON reservation_finalization FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['pending_bill_scope','reservation_finalization','period_adjustment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON %I USING (company_id=NULLIF(current_setting(''app.company_id'',true),'''')::uuid) WITH CHECK (company_id=NULLIF(current_setting(''app.company_id'',true),'''')::uuid)',t);
  END LOOP;
END $$;
COMMIT;
