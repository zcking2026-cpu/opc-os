-- Run after CORE_SCHEMA.sql + BILLING_EXTENSION.sql; leaves no fixtures.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE co uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid();
  t uuid:=gen_random_uuid(); st uuid:=gen_random_uuid(); acc uuid:=gen_random_uuid(); e uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
  f uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); credit uuid:=gen_random_uuid(); cb uuid:=gen_random_uuid();
  a uuid:=gen_random_uuid(); dest uuid:=gen_random_uuid(); v numeric;
BEGIN
  PERFORM set_config('app.company_id',co::text,true);
  INSERT INTO company VALUES(co,'fixture'); INSERT INTO organization(company_id,id,name) VALUES(co,org,'org');
  INSERT INTO principal(company_id,id,org_id,kind) VALUES(co,actor,org,'human');
  INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline) VALUES(co,t,t,actor,'c','g','p','READY',now());
  INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(co,st,t,'s','READY');
  INSERT INTO budget_account(company_id,id,unit,period_start,period_end,cap) VALUES(co,acc,'micro-USD',now()-interval '2 days',now()-interval '1 day',100),
    (co,dest,'micro-USD',now()-interval '1 day',now()+interval '1 day',100);
  INSERT INTO envelope(company_id,id,root_task_id,task_id,account_id,cap,free,held,risk) VALUES(co,e,t,t,acc,40,0,30,10);
  INSERT INTO reservation(company_id,id,envelope_id,step_id,reserve_key,original_amount,held,risk,status) VALUES(co,r,e,st,'1',40,30,10,'RESERVED');
  BEGIN
    INSERT INTO provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key,semantic_hash,evidence_ref,payload,state)
    VALUES(co,f,'usage','p','day1',repeat('a',64),'e','{"billing_kind":"sealed_bucket","amount":25,"unit":"micro-USD"}','PENDING_REVIEW');
    RAISE EXCEPTION 'unsealed bucket accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key,semantic_hash,evidence_ref,payload,state)
    VALUES(co,f,'usage','p','day1',repeat('a',64),'e','{"billing_kind":"sealed_bucket","amount":25,"unit":"micro-USD","seal_ref":"invoice:1","period_start":"2026-10-01T00:00:00Z","period_end":"2026-10-02T00:00:00Z"}','PENDING_REVIEW'),
    (co,credit,'usage','p','credit',repeat('c',64),'e','{"billing_kind":"account_credit","amount":-10,"unit":"micro-USD"}','PENDING_REVIEW');
  IF NOT EXISTS (SELECT 1 FROM pending_bill_exposure WHERE fact_id=f AND account_id IS NULL AND uncovered=25) THEN RAISE EXCEPTION 'missing company gate'; END IF;
  INSERT INTO pending_bill_scope VALUES(co,f,acc,'micro-USD',r,'match');
  SELECT uncovered INTO STRICT v FROM pending_bill_exposure WHERE fact_id=f; IF v<>0 THEN RAISE EXCEPTION 'double counted pending'; END IF;
  BEGIN
    INSERT INTO reservation_finalization(company_id,reservation_id,evidence_ref,reason,released_held,released_risk) VALUES(co,r,'early','complete',30,10);
    RAISE EXCEPTION 'released unresolved risk'; EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO usage_entry(company_id,id,fact_id,provider_account,bill_line,unit,amount,evidence_ref,account_credit)
    VALUES(co,b,f,'p','day1','micro-USD',25,'e',false),(co,cb,credit,'p','credit','micro-USD',-10,'e',true);
  BEGIN
    INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount) VALUES(co,a,b,r,20,5);
    RAISE EXCEPTION 'wrong positive split accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount) VALUES(co,a,b,r,25,0);
  UPDATE reservation SET held=5 WHERE company_id=co AND id=r;
  UPDATE envelope SET held=5,actual=25 WHERE company_id=co AND id=e;
  UPDATE provider_fact_inbox SET state='APPLIED',applied_ref=CASE id WHEN f THEN b ELSE cb END WHERE company_id=co;
  DELETE FROM pending_bill_scope WHERE company_id=co AND fact_id=f;
  INSERT INTO reservation_finalization(company_id,reservation_id,evidence_ref,reason,released_held,released_risk) VALUES(co,r,'closed','complete',5,10);
  INSERT INTO reservation_finalization(company_id,reservation_id,evidence_ref,reason,released_held,released_risk) VALUES(co,r,'closed','complete',5,10) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM envelope WHERE id=e AND (held,risk,free,actual)=(0,0,15,25)) THEN RAISE EXCEPTION 'release mismatch'; END IF;
  SELECT sum(amount) INTO v FROM usage_entry WHERE company_id=co; IF v<>15 THEN RAISE EXCEPTION 'credit net mismatch'; END IF;
  IF EXISTS (SELECT 1 FROM usage_allocation WHERE usage_id=cb) THEN RAISE EXCEPTION 'credit consumed refund'; END IF;
  UPDATE envelope SET closed=true,free=0,cap=25 WHERE company_id=co AND id=e;
  UPDATE budget_account SET status='CLOSED',settled=25 WHERE company_id=co AND id=acc;
  f:=gen_random_uuid(); b:=gen_random_uuid(); a:=gen_random_uuid();
  INSERT INTO provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key,semantic_hash,evidence_ref,payload,state)
    VALUES(co,f,'usage','p','late',repeat('d',64),'e','{"amount":3,"unit":"micro-USD"}','PENDING_REVIEW');
  INSERT INTO usage_entry(company_id,id,fact_id,provider_account,bill_line,unit,amount,evidence_ref) VALUES(co,b,f,'p','late','micro-USD',3,'e');
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount) VALUES(co,a,b,r,0,3);
  UPDATE provider_fact_inbox SET state='APPLIED',applied_ref=b WHERE company_id=co AND id=f;
  INSERT INTO period_adjustment VALUES(co,a,dest,'micro-USD',3,'carry');
  IF (SELECT sum(amount) FROM usage_entry WHERE company_id=co)<>18 THEN RAISE EXCEPTION 'late fee counted twice'; END IF;
  -- Cross-period refund cannot restore more authorization than its carried debit.
  credit:=gen_random_uuid(); cb:=gen_random_uuid();
  INSERT INTO provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key,semantic_hash,evidence_ref,payload,state)
    VALUES(co,credit,'usage','p','late-refund',repeat('f',64),'e','{"amount":-2,"unit":"micro-USD","correction_of_bill_line":"late"}','PENDING_REVIEW');
  INSERT INTO usage_entry(company_id,id,fact_id,provider_account,bill_line,unit,amount,evidence_ref,correction_of)
    VALUES(co,cb,credit,'p','late-refund','micro-USD',-2,'e',b);
  f:=gen_random_uuid();
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount,original_allocation_id) VALUES(co,f,cb,r,0,-2,a);
  UPDATE provider_fact_inbox SET state='APPLIED',applied_ref=cb WHERE company_id=co AND id=credit;
  BEGIN
    INSERT INTO period_adjustment VALUES(co,f,dest,'micro-USD',-3,'incorrect carry');
    RAISE EXCEPTION 'inflated refund carry'; EXCEPTION WHEN check_violation THEN NULL; END;
  DECLARE other uuid:=gen_random_uuid(); BEGIN
    INSERT INTO budget_account(company_id,id,unit,period_start,period_end,cap) VALUES(co,other,'micro-USD',now()-interval '1 day',now()+interval '1 day',100);
    BEGIN INSERT INTO period_adjustment VALUES(co,f,other,'micro-USD',-2,'wrong target');
      RAISE EXCEPTION 'refund restored unrelated account'; EXCEPTION WHEN check_violation THEN NULL; END;
    IF EXISTS(SELECT FROM period_adjustment WHERE target_account_id=other) OR (SELECT sum(debit) FROM period_adjustment WHERE target_account_id=dest)<>3 THEN RAISE EXCEPTION 'wrong-account refusal changed balances'; END IF;
  END;
  INSERT INTO period_adjustment VALUES(co,f,dest,'micro-USD',-2,'credit carry');
  IF (SELECT sum(debit) FROM period_adjustment WHERE target_account_id=dest)<>1 THEN RAISE EXCEPTION 'original account not restored'; END IF;
  IF (SELECT sum(debit) FROM period_adjustment WHERE company_id=co)<>1 THEN RAISE EXCEPTION 'carry mismatch'; END IF;
  BEGIN
    INSERT INTO budget_account(company_id,id,unit,period_start,period_end,cap) VALUES(co,gen_random_uuid(),'cent',now(),now()+interval '1 day',1);
    RAISE EXCEPTION 'ambiguous currency accepted'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
