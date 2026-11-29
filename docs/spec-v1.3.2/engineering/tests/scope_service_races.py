"""Candidate PostgreSQL transaction fixtures. Use ONLY on a disposable empty database.
Usage: python -I scope_service_races.py CORE_SCHEMA.sql TEST_DSN
Uses psycopg 3; inserts synthetic fixture data, does not implement a service.
"""
from hashlib import sha256
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from pathlib import Path
from uuid import uuid4
import json,sys
import psycopg


def verify(ddl,dsn):
    company,org,principal,first,second=(uuid4() for _ in range(5))
    def context(c):
        c.execute('SET LOCAL search_path=opc,pg_catalog');c.execute("SELECT set_config('app.company_id',%s,true)",(str(company),))
    def root(c,id):
        c.execute("INSERT INTO task(company_id,id,root_id,owner_id,contract_ref,goal_ref,plan_ref,status,deadline) VALUES(%s,%s,%s,%s,'c','g','p','ACTIVE',now()+interval '1 day')",(company,id,id,principal))
    with psycopg.connect(dsn,autocommit=True) as c:
        c.execute(ddl.read_text(encoding='utf-8'))
        with c.transaction():
            context(c);c.execute('INSERT INTO company VALUES(%s,\'fixture\')',(company,));c.execute('INSERT INTO company_guard(company_id) VALUES(%s)',(company,));c.execute('INSERT INTO organization(company_id,id,name) VALUES(%s,%s,\'fixture\')',(company,org));c.execute("INSERT INTO principal(company_id,id,org_id,kind) VALUES(%s,%s,%s,'human')",(company,principal,org));root(c,first);root(c,second)
            c.execute("INSERT INTO task_rework_round VALUES(%s,%s,1,'s',%s,'rejection','original scope',%s)",(company,first,'a'*64,principal))
    def amend(key,base):
        with psycopg.connect(dsn) as c:
            context(c);c.execute('INSERT INTO task_rework_scope_change(company_id,task_id,round_no,base_version,scope_version,request_key,request_hash,scope_ref,decision_ref,reason,approver_id) VALUES(%s,%s,1,%s,%s,%s,%s,\'scope\',\'decision\',\'source withdrawn\',%s)',(company,first,base,base+1,key,'a'*64,principal))
    amend('k1',0)
    for key,base,error in [('k2',0,psycopg.errors.UniqueViolation),('k1',1,psycopg.errors.UniqueViolation),('k4',3,psycopg.errors.ForeignKeyViolation)]:
        try:amend(key,base)
        except error:pass
        else:raise AssertionError('invalid scope revision committed')
    amend('k2',1)
    try:
        with psycopg.connect(dsn) as c:
            context(c);c.execute("UPDATE task_rework_scope_change SET scope_ref='different' WHERE company_id=%s",(company,))
    except psycopg.errors.CheckViolation:pass
    else:raise AssertionError('mutated approved scope')
    barrier=Barrier(2)
    def join(req,purpose,key,sync=False,fail=False):
        manifest={'format':1,'service':'dedup:v1','inputs':['source:1'],'purpose':purpose,'rights':'epoch:2','funding':'pool:1','policy':'p1','window':'batch:1','output':'v1'}
        canonical=json.dumps(manifest,sort_keys=True,separators=(',',':')); digest=sha256(canonical.encode()).hexdigest()
        with psycopg.connect(dsn) as c:
            context(c)
            if sync:barrier.wait(timeout=10)
            c.execute('SELECT company_id FROM company_guard WHERE company_id=%s FOR UPDATE',(company,)).fetchone()
            prior=c.execute('SELECT service_task_id,request_hash FROM shared_service_subscription WHERE company_id=%s AND requesting_task_id=%s AND request_key=%s',(company,req,key)).fetchone()
            if prior:
                if prior[1]!=digest:raise ValueError('conflict')
                return prior[0],False
            match=c.execute("SELECT service_task_id,work_manifest FROM shared_service_work WHERE company_id=%s AND work_hash=%s AND admission_state='JOINABLE'",(company,digest)).fetchone()
            if match:
                assert match[1]==manifest;sid=match[0]
            else:
                sid=uuid4();root(c,sid);c.execute("INSERT INTO shared_service_work(company_id,service_task_id,work_hash,work_manifest,admission_state) VALUES(%s,%s,%s,%s,'JOINABLE')",(company,sid,digest,canonical))
                seq=c.execute('UPDATE company_guard SET event_seq=event_seq+1 WHERE company_id=%s RETURNING event_seq',(company,)).fetchone()[0]
                c.execute("INSERT INTO outbox(company_id,id,source_sequence,event_type,aggregate_id,aggregate_version,payload) VALUES(%s,%s,%s,'service.start_intent',%s,0,'{}')",(company,uuid4(),seq,sid))
            if fail:raise RuntimeError('injected rollback')
            c.execute("INSERT INTO shared_service_subscription(company_id,requesting_task_id,request_key,request_hash,service_task_id,binding_ref,subscription_state) VALUES(%s,%s,%s,%s,%s,'binding','ACTIVE')",(company,req,key,digest,sid));return sid,not bool(match)
    with ThreadPoolExecutor(max_workers=2) as pool:out=list(pool.map(lambda req:join(req,'report','k',True),(first,second)))
    sid=out[0][0];assert sid==out[1][0] and sum(x[1] for x in out)==1
    assert join(first,'report','k')==(sid,False) and join(second,'report','k')==(sid,False)
    try:join(first,'other','k')
    except ValueError:pass
    else:raise AssertionError('request identity rebound')
    try:join(first,'other','new',fail=True)
    except RuntimeError:pass
    else:raise AssertionError('injected failure not reached')
    def counts():
        with psycopg.connect(dsn) as c:
            context(c);return tuple(c.execute('SELECT count(*) FROM '+table+' WHERE company_id=%s',(company,)).fetchone()[0] for table in ('task','shared_service_work','shared_service_subscription','outbox'))
    assert counts()==(3,1,2,1),counts()
    sid2,created=join(first,'other','new');assert created and sid2!=sid and counts()==(4,2,3,2)
    print('PASS: scope append/duplicate/stale/gap/immutable; compatible concurrent first requests, replay, conflict, rollback and distinct-purpose admission')

if __name__=='__main__':verify(Path(sys.argv[1]),sys.argv[2])
