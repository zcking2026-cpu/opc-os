-- Run as fixture owner in a disposable DB. The test role and data roll back.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
CREATE ROLE opc_stream_fixture_reader NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA opc TO opc_stream_fixture_reader;
GRANT SELECT ON subscription_stream,subscription_baseline,baseline_page,stream_delivery,subscription_cursor TO opc_stream_fixture_reader;
DO $$DECLARE c uuid; o uuid; p uuid; s uuid; b uuid; ev uuid; i integer; BEGIN
 FOR i IN 1..2 LOOP
  c:=gen_random_uuid(); o:=gen_random_uuid(); p:=gen_random_uuid(); s:=gen_random_uuid(); b:=gen_random_uuid(); ev:=gen_random_uuid();
  IF i=1 THEN PERFORM set_config('fixture.tenant',c::text,true); END IF;
  PERFORM set_config('app.company_id',c::text,true);
  INSERT INTO company VALUES(c,'fixture'); INSERT INTO organization(company_id,id,name) VALUES(c,o,'o'); INSERT INTO principal(company_id,id,org_id,kind) VALUES(c,p,o,'service');
  INSERT INTO subscription_stream VALUES(c,s,p,'key',repeat('0',64),'scope','purpose','all','facts',1,0,0,0,now()+interval '1 hour');
  INSERT INTO subscription_baseline VALUES(c,s,b,'snap',gen_random_uuid(),NULL,'manifest',1);
  INSERT INTO baseline_page VALUES(c,b,1,'empty',repeat('0',64)); INSERT INTO subscription_cursor VALUES(c,gen_random_uuid(),s,b,'page',0,now()+interval '1 hour');
  INSERT INTO outbox(company_id,id,source_sequence,event_type,aggregate_id,aggregate_version,payload) VALUES(c,ev,1,'test',o,1,'{}');
  PERFORM map_stream_event(c,s,1,ev,'{}');
 END LOOP;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
SET LOCAL ROLE opc_stream_fixture_reader;
SELECT set_config('app.company_id',current_setting('fixture.tenant'),true);
DO $$DECLARE t text; n bigint; BEGIN FOREACH t IN ARRAY ARRAY['subscription_stream','subscription_baseline','baseline_page','stream_delivery','subscription_cursor'] LOOP
 EXECUTE format('SELECT count(*) FROM %I WHERE company_id <> current_setting(''app.company_id'')::uuid',t) INTO n;
 IF n<>0 THEN RAISE EXCEPTION 'cross tenant read on %',t; END IF;
 EXECUTE format('SELECT count(*) FROM %I',t) INTO n;
 IF n<>1 THEN RAISE EXCEPTION 'authorized tenant count on %: %',t,n; END IF;
END LOOP; END $$;
ROLLBACK;
