-- Run against a disposable PostgreSQL database initialized with CORE_SCHEMA.sql then BILLING_EXTENSION.sql.
-- The transaction validates both receipts at the commit boundary and rolls back its fixtures.
BEGIN;
SET LOCAL search_path=opc,pg_catalog;
DO $$
DECLARE
  tenant uuid:=gen_random_uuid(); org uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid();
  task_id uuid:=gen_random_uuid(); step_id uuid:=gen_random_uuid(); account uuid:=gen_random_uuid();
  env uuid:=gen_random_uuid(); reserve_id uuid:=gen_random_uuid();
  charge_fact uuid:=gen_random_uuid(); refund_fact uuid:=gen_random_uuid();
  charge_bill uuid:=gen_random_uuid(); refund_bill uuid:=gen_random_uuid();
  charge_line uuid:=gen_random_uuid(); refund_line uuid:=gen_random_uuid();
  inserted integer; refund_count bigint; funded bigint; excess bigint;
BEGIN
  PERFORM set_config('app.company_id',tenant::text,true);
  INSERT INTO company VALUES(tenant,'fixture');
  INSERT INTO organization(company_id,id,name) VALUES(tenant,org,'fixture');
  INSERT INTO principal(company_id,id,org_id,kind) VALUES(tenant,actor,org,'human');
  INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline)
    VALUES(tenant,task_id,task_id,actor,'c','g','p','READY',now());
  INSERT INTO step(company_id,id,task_id,logical_key,status) VALUES(tenant,step_id,task_id,'s','READY');
  INSERT INTO budget_account(company_id,id,unit,period_start,period_end,cap)
    VALUES(tenant,account,'micro-USD',now(),now()+interval '1 day',100);
  INSERT INTO envelope(company_id,id,root_task_id,task_id,account_id,cap,free,held)
    VALUES(tenant,env,task_id,task_id,account,70,0,70);
  INSERT INTO reservation(company_id,id,envelope_id,step_id,reserve_key,original_amount,held,status)
    VALUES(tenant,reserve_id,env,step_id,'r',70,70,'RESERVED');
  INSERT INTO provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key,semantic_hash,evidence_ref,payload,state)
    VALUES(tenant,charge_fact,'usage','p','charge',repeat('a',64),'e','{"amount":100,"unit":"micro-USD"}','PENDING_REVIEW'),
          (tenant,refund_fact,'usage','p','refund',repeat('b',64),'e','{"amount":-10,"unit":"micro-USD","correction_of_bill_line":"charge"}','PENDING_REVIEW');
  INSERT INTO usage_entry(company_id,id,fact_id,provider_account,bill_line,unit,amount,evidence_ref)
    VALUES(tenant,charge_bill,charge_fact,'p','charge','micro-USD',100,'e');
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount)
    VALUES(tenant,charge_line,charge_bill,reserve_id,70,30);
  INSERT INTO usage_entry(company_id,id,fact_id,provider_account,bill_line,unit,amount,correction_of,evidence_ref)
    VALUES(tenant,refund_bill,refund_fact,'p','refund','micro-USD',-10,charge_bill,'e');
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount,original_allocation_id)
    VALUES(tenant,refund_line,refund_bill,reserve_id,0,-10,charge_line);
  BEGIN
    UPDATE usage_allocation SET refunded_overage=0 WHERE company_id=tenant AND id=charge_line;
    RAISE EXCEPTION 'direct update accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    DELETE FROM usage_allocation WHERE company_id=tenant AND id=refund_line;
    RAISE EXCEPTION 'direct delete accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE provider_fact_inbox SET state='APPLIED',applied_ref=CASE id WHEN charge_fact THEN charge_bill ELSE refund_bill END
    WHERE company_id=tenant AND id IN (charge_fact,refund_fact);
  INSERT INTO usage_allocation(company_id,id,usage_id,reservation_id,funded_amount,overage_amount,original_allocation_id)
    VALUES(tenant,gen_random_uuid(),refund_bill,reserve_id,0,-10,charge_line)
    ON CONFLICT(company_id,usage_id,reservation_id) DO NOTHING;
  GET DIAGNOSTICS inserted=ROW_COUNT;
  SELECT count(*) INTO refund_count FROM usage_allocation WHERE company_id=tenant AND usage_id=refund_bill;
  SELECT refunded_funded,refunded_overage INTO STRICT funded,excess FROM usage_allocation WHERE company_id=tenant AND id=charge_line;
  IF inserted<>0 OR refund_count<>1 OR funded<>0 OR excess<>10 THEN
    RAISE EXCEPTION 'replay inserted %, refund rows %, cumulative %/% (expected 0, 1, 0/10)',inserted,refund_count,funded,excess;
  END IF;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
