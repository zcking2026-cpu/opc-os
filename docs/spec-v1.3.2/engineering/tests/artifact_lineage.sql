-- On a disposable database initialized with CORE_SCHEMA.sql, run as the test fixture owner.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE co uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); principal_id uuid:=gen_random_uuid();
  t uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); child uuid:=gen_random_uuid();
  h text:=repeat('a',64); h2 text:=repeat('b',64); sources jsonb; parents jsonb;
BEGIN
  PERFORM set_config('app.company_id',co::text,true);
  INSERT INTO company VALUES(co,'fixture');
  INSERT INTO organization(company_id,id,name) VALUES(co,org,'fixture');
  INSERT INTO principal(company_id,id,org_id,kind) VALUES(co,principal_id,org,'human');
  INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline)
    VALUES(co,t,t,principal_id,'contract','goal','plan','ACTIVE',now());
  sources:=jsonb_build_array(jsonb_build_object('source_id','A','source_version','1','source_hash',h,'rights_ref','rA','rights_generation',1),
                            jsonb_build_object('source_id','B','source_version','1','source_hash',h2,'rights_ref','rB','rights_generation',2));
  parents:=jsonb_build_array(jsonb_build_object('logical_id',p,'version',1,'content_hash',h));
  INSERT INTO artifact_staging_manifest VALUES(co,t,p,1,h,'stage:1','rights','internal',sources,'[]','acquisition');
  INSERT INTO artifact_version(company_id,id,task_id,logical_id,version,content_hash,storage_ref,rights_ref,classification)
    VALUES(co,gen_random_uuid(),t,p,1,h,'stage:1','rights','internal');
  BEGIN
    INSERT INTO artifact_staging_manifest VALUES(co,t,child,1,h2,'stage:2','rights','internal',sources-1,parents,'derivation');
    RAISE EXCEPTION 'accepted derived artifact that lost source B';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO artifact_staging_manifest VALUES(co,t,child,1,h2,'stage:2','rights','internal',sources,parents,'derivation');
  BEGIN
    INSERT INTO artifact_version(company_id,id,task_id,logical_id,version,content_hash,storage_ref,rights_ref,classification)
      VALUES(co,gen_random_uuid(),t,child,1,h2,'stage:2','wrong','internal');
    RAISE EXCEPTION 'accepted mismatched rights';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO artifact_version(company_id,id,task_id,logical_id,version,content_hash,storage_ref,rights_ref,classification)
    VALUES(co,gen_random_uuid(),t,child,1,h2,'stage:2','rights','internal');
  IF (SELECT count(*) FROM artifact_staging_manifest m WHERE m.company_id=co AND m.sources @> '[{"source_id":"B","source_version":"1"}]')<>2 THEN
    RAISE EXCEPTION 'reverse provenance lookup lost a descendant';
  END IF;
END $$;
ROLLBACK;
