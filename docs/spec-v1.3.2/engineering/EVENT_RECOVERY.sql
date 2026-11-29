-- PostgreSQL; install after CORE_SCHEMA.sql. Fresh-install candidate, no role grants.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
CREATE TABLE subscription_stream (
 company_id uuid NOT NULL, stream_id uuid NOT NULL, principal_id uuid NOT NULL,
 idem_key text NOT NULL, request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
 scope_ref text NOT NULL, purpose text NOT NULL, filter_ref text NOT NULL,
 consumer_kind text NOT NULL CHECK(consumer_kind IN ('facts','projection')),
 scope_generation bigint NOT NULL CHECK(scope_generation>=0), cut_source bigint NOT NULL CHECK(cut_source>=0),
 scanned_source bigint NOT NULL CHECK(scanned_source>=cut_source), last_visible bigint NOT NULL DEFAULT 0 CHECK(last_visible>=0),
 expires_at timestamptz NOT NULL, PRIMARY KEY(company_id,stream_id), UNIQUE(company_id,principal_id,idem_key),
 FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id));
CREATE TABLE subscription_baseline (
 company_id uuid NOT NULL, stream_id uuid NOT NULL, baseline_id uuid NOT NULL, snapshot_ref text NOT NULL,
 ledger_watermark uuid NOT NULL, checkpoint_ref text, manifest_ref text NOT NULL, page_count bigint NOT NULL CHECK(page_count>0),
 PRIMARY KEY(company_id,baseline_id), UNIQUE(company_id,stream_id), UNIQUE(company_id,stream_id,baseline_id),
 FOREIGN KEY(company_id,stream_id) REFERENCES subscription_stream);
-- A committed stream always has exactly one baseline, including an empty one.
ALTER TABLE subscription_stream ADD FOREIGN KEY(company_id,stream_id)
 REFERENCES subscription_baseline(company_id,stream_id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE baseline_page (
 company_id uuid NOT NULL, baseline_id uuid NOT NULL, page_no bigint NOT NULL CHECK(page_no>=1),
 page_ref text NOT NULL, content_hash text NOT NULL CHECK(content_hash ~ '^[0-9a-f]{64}$'), PRIMARY KEY(company_id,baseline_id,page_no),
 FOREIGN KEY(company_id,baseline_id) REFERENCES subscription_baseline);
CREATE TABLE stream_delivery (
 company_id uuid NOT NULL, stream_id uuid NOT NULL, stream_sequence bigint NOT NULL CHECK(stream_sequence>0),
 event_id uuid NOT NULL, envelope jsonb NOT NULL CHECK(jsonb_typeof(envelope)='object'),
 PRIMARY KEY(company_id,stream_id,stream_sequence), UNIQUE(company_id,stream_id,event_id),
 FOREIGN KEY(company_id,stream_id) REFERENCES subscription_stream, FOREIGN KEY(company_id,event_id) REFERENCES outbox(company_id,id));
CREATE TABLE subscription_cursor (
 company_id uuid NOT NULL, token uuid NOT NULL, stream_id uuid NOT NULL, baseline_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('events','page')), position bigint NOT NULL CHECK(position>=0), expires_at timestamptz NOT NULL,
 PRIMARY KEY(company_id,token), FOREIGN KEY(company_id,stream_id,baseline_id) REFERENCES subscription_baseline(company_id,stream_id,baseline_id));
DO $$DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['subscription_stream','subscription_baseline','baseline_page','stream_delivery','subscription_cursor'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY same_company ON %I USING (company_id = nullif(current_setting(''app.company_id'',true),'''')::uuid)',t);
END LOOP; END$$;
-- Validate exactly the contiguous page set declared on a committed baseline. PK +
-- positive page numbers + count and max enforce no holes, including the empty ledger case (one page).
CREATE FUNCTION verify_baseline_pages() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE n bigint; actual bigint; last_no bigint; BEGIN
 SELECT page_count INTO STRICT n FROM subscription_baseline WHERE company_id=NEW.company_id AND baseline_id=NEW.baseline_id;
 SELECT count(*),max(page_no) INTO actual,last_no FROM baseline_page WHERE company_id=NEW.company_id AND baseline_id=NEW.baseline_id;
 IF actual<>n OR last_no IS DISTINCT FROM n THEN RAISE EXCEPTION 'incomplete baseline' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER baseline_complete AFTER INSERT ON subscription_baseline DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_baseline_pages();
CREATE FUNCTION bound_baseline_page() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN IF NEW.page_no>(SELECT page_count FROM subscription_baseline WHERE company_id=NEW.company_id AND baseline_id=NEW.baseline_id) THEN
 RAISE EXCEPTION 'page beyond manifest' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
CREATE TRIGGER page_bound BEFORE INSERT ON baseline_page FOR EACH ROW EXECUTE FUNCTION bound_baseline_page();
-- No UPDATE privilege for any immutable manifest/cursor/delivery; retention deletion is a separate, audited role.
CREATE TRIGGER immutable_baseline BEFORE UPDATE ON subscription_baseline FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_page BEFORE UPDATE ON baseline_page FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_delivery BEFORE UPDATE ON stream_delivery FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_cursor BEFORE UPDATE ON subscription_cursor FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
-- A trusted projector supplies an authorized envelope, or SQL NULL for a filtered event.
-- Keep EXECUTE restricted to the projector role (deployment-specific GRANT).
CREATE FUNCTION map_stream_event(c uuid, st uuid, generation bigint, ev uuid, visible jsonb)
RETURNS bigint LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE sub subscription_stream%ROWTYPE; src bigint; n bigint; BEGIN
 SELECT * INTO STRICT sub FROM subscription_stream WHERE company_id=c AND stream_id=st FOR UPDATE;
 IF sub.scope_generation<>generation OR sub.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'rebase_required'; END IF;
 SELECT source_sequence INTO STRICT src FROM outbox WHERE company_id=c AND id=ev;
 IF src<=sub.cut_source THEN RAISE EXCEPTION 'event predates stream'; END IF;
 IF src<=sub.scanned_source THEN SELECT stream_sequence INTO n FROM stream_delivery WHERE company_id=c AND stream_id=st AND event_id=ev; RETURN n; END IF;
 IF src<>sub.scanned_source+1 THEN RAISE EXCEPTION 'source gap'; END IF;
 n:=sub.last_visible;
 IF visible IS NOT NULL THEN
   n:=n+1;
   INSERT INTO stream_delivery VALUES(c,st,n,ev,visible || jsonb_build_object('company_id',c,'event_id',ev,'stream_id',st,'stream_sequence',n));
 END IF;
 UPDATE subscription_stream SET scanned_source=src,last_visible=n WHERE company_id=c AND stream_id=st;
 RETURN CASE WHEN visible IS NULL THEN NULL ELSE n END;
END $$;
REVOKE ALL ON FUNCTION map_stream_event(uuid,uuid,bigint,uuid,jsonb) FROM PUBLIC;
COMMIT;
