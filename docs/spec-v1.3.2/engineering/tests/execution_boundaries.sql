-- Apply after CORE_SCHEMA.sql in an isolated database. Fixture rows roll back.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE co uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid();
 t uuid:=gen_random_uuid(); r1 uuid:=gen_random_uuid(); r2 uuid:=gen_random_uuid(); r3 uuid:=gen_random_uuid();
 a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); la uuid:=gen_random_uuid(); lb uuid:=gen_random_uuid();
 acc uuid:=gen_random_uuid(); env uuid:=gen_random_uuid(); res uuid:=gen_random_uuid(); act uuid:=gen_random_uuid(); appr uuid:=gen_random_uuid();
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
 INSERT INTO approval(company_id,id,action_id,issuer_id,params_hash,scope_ref,remaining,expires_at,status) VALUES(co,appr,act,actor,repeat('a',64),'scope',3,now()+interval '1 hour','ACTIVE');
 INSERT INTO dispatch_attempt(company_id,id,action_id,attempt_no,approval_id,lease_id,reservation_id,provider_account,provider_key,commit_sequence,stop_epoch,state)
 VALUES(co,old_id,act,1,appr,lb,res,'provider','key',1,0,'AUTHORIZED');
 FOR parked IN SELECT unnest(ARRAY['BLOCKED','CANCELLING','WAITING_APPROVAL']) LOOP
   UPDATE task SET status=parked WHERE id=t;
   BEGIN UPDATE dispatch_attempt SET state='HANDOFF_MARKED',handoff_at=now() WHERE id=old_id; RAISE EXCEPTION 'dispatch from %',parked; EXCEPTION WHEN check_violation THEN NULL; END;
 END LOOP;
 UPDATE task SET status='ACTIVE' WHERE id=t;
 BEGIN UPDATE action_intent SET state='RETRY_READY' WHERE id=act; RAISE EXCEPTION 'retry with open attempt'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE dispatch_attempt SET state='NOT_SENT' WHERE id=old_id;
 BEGIN UPDATE dispatch_attempt SET state='AUTHORIZED' WHERE id=old_id; RAISE EXCEPTION 'terminal attempt revived'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE action_intent SET state='RETRY_READY' WHERE id=act;
 INSERT INTO dispatch_attempt(company_id,id,action_id,attempt_no,approval_id,lease_id,reservation_id,provider_account,provider_key,commit_sequence,stop_epoch,state)
 VALUES(co,next_id,act,2,appr,lb,res,'provider','key',2,0,'AUTHORIZED');
 UPDATE action_intent SET state='DISPATCH_INTENT' WHERE id=act;
 UPDATE dispatch_attempt SET state='HANDOFF_MARKED',handoff_at=now() WHERE id=next_id;
 BEGIN UPDATE dispatch_attempt SET state='AUTHORIZED',handoff_at=NULL WHERE id=next_id; RAISE EXCEPTION 'handoff reversed'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE dispatch_attempt SET stop_epoch=9 WHERE id=next_id; RAISE EXCEPTION 'generation rewritten'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE dispatch_attempt SET state='NO_EFFECT' WHERE id=next_id;
 UPDATE action_intent SET state='RETRY_READY' WHERE id=act;
 UPDATE step SET status='LOST' WHERE id=a;
 -- Simulate an incorrect projection skipping the independent loss decision.
 BEGIN
   UPDATE step SET status='RETRY_READY' WHERE id=a;
   INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at) VALUES(co,gen_random_uuid(),t,a,r1,actor,2,now()+interval '1 hour');
   RAISE EXCEPTION 'unverified single-Step loss reclaimed on healthy Run';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE step SET status='VERIFYING' WHERE id=b; UPDATE step SET status='LOST' WHERE id=b;
 UPDATE task SET status='WAITING_APPROVAL' WHERE id=t; UPDATE run SET status='LOST' WHERE id=r1;
 BEGIN UPDATE run SET status='RUNNING' WHERE id=r1; RAISE EXCEPTION 'lost Run revived'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO task_rework_scope_change(company_id,task_id,round_no,base_version,scope_version,request_key,request_hash,scope_ref,decision_ref,reason,approver_id)
 VALUES(co,t,0,0,1,'expand',repeat('a',64),'full scope','decision','new source',actor);
 IF EXISTS (SELECT FROM task_rework_round WHERE task_id=t) THEN RAISE EXCEPTION 'invented rework'; END IF;
 UPDATE task SET status='READY' WHERE id=t;
 INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status) VALUES(co,r2,t,actor,'m',2,'ADMITTED');
 INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(co,gen_random_uuid(),t,'added-source','READY');
 UPDATE task SET status='ACTIVE' WHERE id=t;
 INSERT INTO run_successor VALUES(co,t,0,r1,r2,'readmit');
 INSERT INTO step_dependency(company_id,id,step_id,depends_on) SELECT co,gen_random_uuid(),id,a FROM step WHERE task_id=t AND logical_key='added-source';
 UPDATE run SET status='RUNNING' WHERE id=r2; UPDATE run SET status='WAITING' WHERE id=r2;
 INSERT INTO lost_lease_decision VALUES(co,t,0,a,r1,r2,la,1,'retry','verified',NULL);
 UPDATE step SET status='RETRY_READY' WHERE id=a;
 UPDATE company_guard SET stopped=true,stop_epoch=1 WHERE company_id=co;
 BEGIN UPDATE company_guard SET stopped=false,stop_epoch=2,release_inventory_ref='premature' WHERE company_id=co; RAISE EXCEPTION 'released before inventory'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE run SET status='LOST' WHERE id=r2;
 UPDATE company_guard SET stopped=false,stop_epoch=2,release_inventory_ref='signed inventory 1' WHERE company_id=co;
 INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status) VALUES(co,r3,t,actor,'m',3,'ADMITTED');
 INSERT INTO run_successor VALUES(co,t,0,r2,r3,'post-stop');
 INSERT INTO lost_lease_decision VALUES(co,t,0,b,r1,r3,lb,1,'resume','verified','checkpoint');
 UPDATE step SET status='READY_TO_RESUME' WHERE id=b;
 INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at)
 VALUES(co,gen_random_uuid(),t,a,r3,actor,2,now()+interval '1 hour'),(co,gen_random_uuid(),t,b,r3,actor,2,now()+interval '1 hour');
 UPDATE step SET status='LEASED',epoch=2 WHERE id IN (a,b);
 IF (SELECT count(*) FROM lease WHERE company_id=co AND active AND epoch=2)<>2 OR (SELECT count(*) FROM step WHERE task_id=t)<>3 THEN RAISE EXCEPTION 'lost Step identity'; END IF;
END $$;
ROLLBACK;
