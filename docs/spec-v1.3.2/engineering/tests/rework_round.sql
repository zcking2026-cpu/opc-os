-- Use only on a disposable database initialized with CORE_SCHEMA.sql.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE c uuid:=gen_random_uuid(); o uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid(); verifier uuid:=gen_random_uuid(); t uuid:=gen_random_uuid(); s0 uuid:=gen_random_uuid(); s1 uuid:=gen_random_uuid(); r0 uuid:=gen_random_uuid(); r1 uuid:=gen_random_uuid();
BEGIN
 PERFORM set_config('app.company_id',c::text,true);
 INSERT INTO company VALUES(c,'fixture');
 INSERT INTO company_guard(company_id) VALUES(c);
 INSERT INTO organization(company_id,id,name) VALUES(c,o,'media');
 INSERT INTO principal(company_id,id,org_id,kind) VALUES(c,worker,o,'agent'),(c,verifier,o,'human');
 INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline) VALUES(c,t,t,worker,'contract','goal','plan','VERIFYING',now());
 INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(c,s0,t,'draft','SUCCEEDED');
 INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status) VALUES(c,r0,t,worker,'m',1,'SUCCEEDED');
 INSERT INTO task_rework_round VALUES(c,t,1,'submission:1',repeat('a',64),'reject:1','rewrite-draft',verifier);
 BEGIN
  INSERT INTO task_rework_round VALUES(c,t,2,'submission:1',repeat('a',64),'reject:1','rewrite-draft',verifier);
  RAISE EXCEPTION 'duplicate rejection opened another round';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status,rework_no) VALUES(c,r1,t,worker,'m',2,'ADMITTED',1);
 INSERT INTO step(company_id,id,task_id,logical_key,status,rework_no,previous_step_id,previous_round_no) VALUES(c,s1,t,'draft','READY',1,s0,0);
 BEGIN
  INSERT INTO step(company_id,id,task_id,logical_key,status,rework_no,previous_step_id,previous_round_no) VALUES(c,gen_random_uuid(),t,'draft','READY',1,s0,0);
  RAISE EXCEPTION 'duplicate rework step';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 UPDATE task SET status='ACTIVE' WHERE id=t;
 -- Claim a first-round Step via the current rework Run. Only the round FK should reject it.
 INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(c,gen_random_uuid(),t,'other','READY') RETURNING id INTO s0;
 BEGIN
  INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at,round_no) VALUES(c,gen_random_uuid(),t,s0,r1,worker,1,now()+interval '1 minute',0);
  RAISE EXCEPTION 'cross-round lease';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at,round_no) VALUES(c,gen_random_uuid(),t,s1,r1,worker,1,now()+interval '1 minute',1);
 IF NOT EXISTS(SELECT FROM step WHERE company_id=c AND task_id=t AND logical_key='draft' AND status='SUCCEEDED' AND round_no=0) THEN RAISE EXCEPTION 'original step lost'; END IF;
END $$;
ROLLBACK;
