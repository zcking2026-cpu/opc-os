-- Apply after CORE_SCHEMA.sql in an isolated database. Fixture rows roll back.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE co uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid();
 t uuid:=gen_random_uuid(); r1 uuid:=gen_random_uuid(); r2 uuid:=gen_random_uuid(); r3 uuid:=gen_random_uuid();
 a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); la uuid:=gen_random_uuid(); lb uuid:=gen_random_uuid();
 acc uuid:=gen_random_uuid(); env uuid:=gen_random_uuid(); res uuid:=gen_random_uuid(); act uuid:=gen_random_uuid(); appr uuid:=gen_random_uuid();
 g uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); wk date:=date_trunc('week',now() AT TIME ZONE 'UTC')::date;
 until_at timestamptz:=least(now()+interval '1 hour', (wk+7)::timestamp AT TIME ZONE 'UTC');
 old_id uuid:=gen_random_uuid(); next_id uuid:=gen_random_uuid(); parked text;
BEGIN
 PERFORM set_config('app.company_id',co::text,true);
 INSERT INTO company VALUES(co,'fixture'); INSERT INTO company_guard(company_id) VALUES(co);
 INSERT INTO organization(company_id,id,name) VALUES(co,org,'fixture');
 INSERT INTO principal(company_id,id,org_id,kind) VALUES(co,actor,org,'human');
 INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline)
 VALUES(co,t,t,actor,'contract','goal','plan','ACTIVE',now()+interval '1 hour');
 INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status) VALUES(co,r1,t,actor,'m',1,'RUNNING');
 INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(co,a,t,'draft','READY'),(co,b,t,'check','READY');
 INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at) VALUES(co,la,t,a,r1,actor,1,now()+interval '1 hour');
 UPDATE step SET status='WAITING',epoch=1 WHERE id=a;
 BEGIN UPDATE run SET status='WAITING' WHERE id=r1; RAISE EXCEPTION 'parked runnable sibling'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at) VALUES(co,lb,t,b,r1,actor,1,now()+interval '1 hour');
 UPDATE step SET status='RUNNING',epoch=1 WHERE id=b;
 INSERT INTO budget_account(company_id,id,unit,period_start,period_end,cap) VALUES(co,acc,'micro-USD',now(),now()+interval '1 day',10);
 INSERT INTO envelope(company_id,id,root_task_id,task_id,account_id,cap,free,held) VALUES(co,env,t,t,acc,10,9,1);
 INSERT INTO reservation(company_id,id,envelope_id,step_id,reserve_key,original_amount,held,status) VALUES(co,res,env,b,'use',1,1,'RESERVED');
 INSERT INTO action_intent(company_id,id,step_id,capability_ref,business_key,params_hash,target_ref,state) VALUES(co,act,b,'cap','k',repeat('a',64),'target','DISPATCH_INTENT');
 INSERT INTO direction_grant VALUES(co,g,'target','cap','policy:v1',1,now()+interval '2 hours',false);
 BEGIN
  INSERT INTO approval(company_id,id,action_id,issuer_id,params_hash,scope_ref,remaining,expires_at,status,direction_id,issued_week) VALUES(co,appr,act,actor,repeat('b',64),'policy:v1',1,until_at,'ACTIVE',g,wk);
  RAISE EXCEPTION 'wrong hash accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO approval(company_id,id,action_id,issuer_id,params_hash,scope_ref,remaining,expires_at,status,direction_id,issued_week) VALUES(co,appr,act,actor,repeat('a',64),'policy:v1',1,until_at,'ACTIVE',g,wk);
 INSERT INTO action_intent(company_id,id,step_id,capability_ref,business_key,params_hash,target_ref,state) VALUES(co,other,b,'cap','k2',repeat('a',64),'target','DISPATCH_INTENT');
 BEGIN
  INSERT INTO approval(company_id,id,action_id,issuer_id,params_hash,scope_ref,remaining,expires_at,status,direction_id,issued_week) VALUES(co,gen_random_uuid(),other,actor,repeat('a',64),'policy:v1',1,until_at,'ACTIVE',g,wk);
  RAISE EXCEPTION 'weekly limit ignored'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE approval SET remaining=0,status='EXHAUSTED',version=version+1 WHERE id=appr;
 INSERT INTO dispatch_attempt(company_id,id,action_id,attempt_no,approval_id,lease_id,reservation_id,provider_account,provider_key,commit_sequence,stop_epoch,state)
 VALUES(co,old_id,act,1,appr,lb,res,'provider','key',1,0,'AUTHORIZED');
 BEGIN
 UPDATE dispatch_attempt SET state='HANDOFF_MARKED',handoff_at=now() WHERE id=old_id;
 RAISE EXCEPTION USING ERRCODE='Z9991',MESSAGE='undo successful handoff for revocation check'; EXCEPTION WHEN SQLSTATE 'Z9991' THEN NULL; END;
 UPDATE direction_grant SET revoked=true WHERE id=g;
 BEGIN UPDATE dispatch_attempt SET state='HANDOFF_MARKED',handoff_at=now() WHERE id=old_id; RAISE EXCEPTION 'revocation ignored'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;
