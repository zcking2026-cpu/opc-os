"""Run against an isolated empty PostgreSQL database, as fixture owner, with psycopg 3.
python -I lost_run_race.py CORE_SCHEMA.sql TEST_DSN
The fixture tests database and transaction invariants, not a production command handler.
"""
from pathlib import Path
from uuid import uuid4
from threading import Barrier
from concurrent.futures import ThreadPoolExecutor
import sys
import psycopg


def test(ddl,dsn,cancelled=False):
    co,org,worker,t,old,step,expired,other=(uuid4() for _ in range(8))
    def ctx(c):
        c.execute('SET LOCAL search_path=opc,pg_catalog');c.execute("SELECT set_config('app.company_id',%s,true)",(str(co),))
    def run(c,r,n,status):
        c.execute("INSERT INTO run(company_id,id,task_id,principal_id,manifest_ref,attempt_no,status) VALUES(%s,%s,%s,%s,'manifest',%s,%s)",(co,r,t,worker,n,status))
    def lease(c,r,ident,epoch):
        c.execute("INSERT INTO lease(company_id,id,task_id,step_id,run_id,worker_id,epoch,expires_at) VALUES(%s,%s,%s,%s,%s,%s,%s,now()+interval '1 minute')",(co,ident,t,step,r,worker,epoch))
    with psycopg.connect(dsn,autocommit=True) as c:
        c.execute(ddl.read_text(encoding='utf-8'))
        with c.transaction():
            ctx(c);c.execute("INSERT INTO company VALUES(%s,'test')",(co,));c.execute('INSERT INTO company_guard(company_id) VALUES(%s)',(co,));c.execute("INSERT INTO organization(company_id,id,name) VALUES(%s,%s,'media')",(co,org));c.execute("INSERT INTO principal(company_id,id,org_id,kind) VALUES(%s,%s,%s,'agent')",(co,worker,org));c.execute("INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline) VALUES(%s,%s,%s,%s,'c','g','p','ACTIVE',now()+interval '1 hour')",(co,t,t,worker));run(c,old,1,'RUNNING');c.execute("INSERT INTO step(company_id,id,task_id,logical_key,status,epoch) VALUES(%s,%s,%s,'draft','READY',0)",(co,step,t));lease(c,old,expired,1);c.execute("UPDATE step SET status='RUNNING',epoch=1 WHERE id=%s",(step,));c.execute("UPDATE lease SET expires_at=now()-interval '1 second',active=false WHERE id=%s",(expired,));c.execute("UPDATE step SET status='LOST' WHERE id=%s",(step,));c.execute("UPDATE run SET status='LOST' WHERE id=%s",(old,))
    b=Barrier(2)
    def recover(i):
        with psycopg.connect(dsn) as c:
            ctx(c);b.wait(timeout=10);c.execute('SELECT company_id FROM company_guard WHERE company_id=%s FOR UPDATE',(co,)).fetchone()
            prior=c.execute('SELECT successor_id FROM lost_lease_decision WHERE company_id=%s AND lease_id=%s',(co,expired)).fetchone()
            if prior:return prior[0],False
            new=uuid4();run(c,new,2,'ADMITTED');c.execute("INSERT INTO run_successor VALUES(%s,%s,0,%s,%s,'local-only:verified')",(co,t,old,new));c.execute("INSERT INTO lost_lease_decision VALUES(%s,%s,0,%s,%s,%s,%s,1,'retry','local-only:verified',NULL)",(co,t,step,old,new,expired));c.execute("UPDATE step SET status='RETRY_READY' WHERE id=%s",(step,));return new,True
    with ThreadPoolExecutor(max_workers=2) as pool:result=list(pool.map(recover,(1,2)))
    new=result[0][0];assert result[1][0]==new and sum(r[1] for r in result)==1
    with psycopg.connect(dsn) as c:
        ctx(c);assert c.execute('SELECT count(*) FROM lease WHERE active').fetchone()==(0,);assert c.execute('SELECT count(*) FROM task_rework_round').fetchone()==(0,);assert c.execute('SELECT status FROM task WHERE id=%s',(t,)).fetchone()==('ACTIVE',)
        for misleading in (other,old):
            try:
                with c.transaction():
                    if misleading==other:run(c,other,3,'FAILED')
                    lease(c,misleading,uuid4(),2)
            except psycopg.errors.CheckViolation:pass
            else:raise AssertionError('invalid recovery lease accepted')
        # Probe each status in an isolated savepoint. No synthetic state carries
        # over into the next probe. The cancelled-before-claim case is also
        # exercised across committed transactions below in the dedicated mode.
        for task_state in ('CANCELLING','BLOCKED','WAITING_APPROVAL','STALE','VERIFYING','CANCELLED'):
            with c.transaction(force_rollback=True):
                c.execute('UPDATE task SET status=%s WHERE id=%s',(task_state,t))
                try:
                    with c.transaction(): lease(c,new,uuid4(),2)
                except psycopg.errors.CheckViolation: pass
                else: raise AssertionError('non-active task claimed: '+task_state)
        for epoch in (1,3):
            try:
                with c.transaction(): lease(c,new,uuid4(),epoch)
            except psycopg.errors.CheckViolation: pass
            else: raise AssertionError('incorrect epoch accepted')
        # A sibling may keep running while another Step waits. After all park,
        # an already decided lease can wake only with its original retry mode.
        for parked in ('WAITING','CHECKPOINTED'):
            with c.transaction(force_rollback=True):
                c.execute("UPDATE run SET status='RUNNING' WHERE id=%s",(new,))
                try:
                    with c.transaction(): c.execute('UPDATE run SET status=%s WHERE id=%s',(parked,new))
                except psycopg.errors.CheckViolation: pass
                else: raise AssertionError('runnable Step parked')
                c.execute("UPDATE step SET status='LOST' WHERE id=%s",(step,))
                c.execute('UPDATE run SET status=%s WHERE id=%s',(parked,new))
                c.execute("UPDATE step SET status='RETRY_READY' WHERE id=%s",(step,))
                nxt=uuid4()
                try:
                    with c.transaction():
                        c.execute("UPDATE run SET status='RUNNING',resume_lease_id=%s WHERE id=%s",(nxt,new))
                        c.execute('SET CONSTRAINTS resume_needs_matching_lease IMMEDIATE')
                except psycopg.errors.CheckViolation: pass
                else: raise AssertionError('resume without lease accepted')
                c.execute("UPDATE run SET status='RUNNING',resume_lease_id=%s WHERE id=%s",(nxt,new));lease(c,new,nxt,2)
                c.execute("UPDATE step SET status='LEASED',epoch=2 WHERE id=%s",(step,));c.execute('SET CONSTRAINTS ALL IMMEDIATE')
        if cancelled:
            pool=uuid4()
            c.execute("INSERT INTO resource_pool(company_id,id,kind,unit,capacity) VALUES(%s,%s,'slot','slot',1)",(co,pool))
            c.execute("UPDATE run SET status='CANCELLING' WHERE id=%s",(new,));c.execute("UPDATE run SET status='CANCELLED' WHERE id=%s",(new,));c.commit()
            try:
                with c.transaction():
                    ctx(c);c.execute('SELECT company_id FROM company_guard WHERE company_id=%s FOR UPDATE',(co,));c.execute('UPDATE resource_pool SET reserved=reserved+1 WHERE id=%s',(pool,));c.execute("INSERT INTO outbox(company_id,id,source_sequence,event_type,aggregate_id,aggregate_version,payload) VALUES (%s,%s,1,'step.claimed',%s,2,'{}')",(co,uuid4(),step));lease(c,new,uuid4(),2)
            except psycopg.errors.CheckViolation: pass
            else: raise AssertionError('cancelled successor claimed')
            ctx(c);assert c.execute('SELECT reserved FROM resource_pool WHERE id=%s',(pool,)).fetchone()==(0,);assert c.execute('SELECT count(*) FROM outbox WHERE company_id=%s',(co,)).fetchone()==(0,);assert c.execute('SELECT count(*) FROM lease WHERE active AND company_id=%s',(co,)).fetchone()==(0,);assert c.execute('SELECT epoch FROM step WHERE id=%s',(step,)).fetchone()==(1,)
            print('PASS: committed cancellation rejects successor claim; lease, epoch, capacity and outbox unchanged')
            return
        lease(c,new,uuid4(),2);c.execute("UPDATE step SET epoch=2,status='LEASED' WHERE id=%s",(step,));assert c.execute('SELECT count(*) FROM lease WHERE active AND epoch=2 AND run_id=%s',(new,)).fetchone()==(1,)
        assert not c.execute('SELECT 1 FROM lease WHERE company_id=%s AND id=%s AND run_id=%s AND epoch=1 AND active AND expires_at>clock_timestamp()',(co,expired,old)).fetchone()
    print('PASS: two supervisors, one successor and decision, no immediate lease or rework, lost/wrong run denied, same Step claimed with higher epoch')

if __name__=='__main__':test(Path(sys.argv[1]),sys.argv[2], '--cancel-first' in sys.argv[3:])
