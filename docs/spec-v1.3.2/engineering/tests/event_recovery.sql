-- Run after CORE_SCHEMA + EVENT_RECOVERY in a fresh test database.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$DECLARE c uuid:=gen_random_uuid(); o uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); s uuid:=gen_random_uuid();
 a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); base uuid:=gen_random_uuid(); n bigint; BEGIN
 PERFORM set_config('app.company_id',c::text,true);
 INSERT INTO company VALUES(c,'test'); INSERT INTO organization(company_id,id,name) VALUES(c,o,'test');
 INSERT INTO principal(company_id,id,org_id,kind) VALUES(c,p,o,'service');
 INSERT INTO subscription_stream VALUES(c,s,p,'open',repeat('0',64),'scope','test','filter','facts',3,0,0,0,now()+interval '1 day');
 INSERT INTO subscription_baseline VALUES(c,s,base,'snap',gen_random_uuid(),NULL,'fixed',1);
 BEGIN SET CONSTRAINTS baseline_complete IMMEDIATE; RAISE EXCEPTION 'incomplete snapshot accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO baseline_page VALUES(c,base,1,'empty',repeat('0',64));
 SET CONSTRAINTS baseline_complete IMMEDIATE;
 BEGIN INSERT INTO baseline_page VALUES(c,base,2,'extra',repeat('0',64)); RAISE EXCEPTION 'extra page accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO subscription_cursor VALUES(c,gen_random_uuid(),s,base,'events',0,now()+interval '1 day');
 INSERT INTO outbox(company_id,id,source_sequence,event_type,aggregate_id,aggregate_version,payload) VALUES
  (c,a,1,'x',o,1,'{}'),(c,b,2,'x',o,1,'{}'),(c,d,3,'x',o,2,'{}');
 BEGIN PERFORM map_stream_event(c,s,3,b,'{}'); RAISE EXCEPTION 'gap accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'source gap' THEN RAISE; END IF; END;
 n:=map_stream_event(c,s,3,a,'{}'); IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'first position'; END IF;
 n:=map_stream_event(c,s,3,b,NULL); IF n IS NOT NULL THEN RAISE EXCEPTION 'filtered event exposed'; END IF;
 n:=map_stream_event(c,s,3,a,'{}'); IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'duplicate moved'; END IF;
 BEGIN PERFORM map_stream_event(c,s,4,d,'{}'); RAISE EXCEPTION 'generation accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rebase_required' THEN RAISE; END IF; END;
 n:=map_stream_event(c,s,3,d,'{}'); IF n IS DISTINCT FROM 2 OR (SELECT count(*) FROM stream_delivery WHERE stream_id=s)<>2 THEN RAISE EXCEPTION 'numbering'; END IF;
END $$;
ROLLBACK;
