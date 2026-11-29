"""Two PostgreSQL sessions replay one stream position. Use a disposable initialized
schema (CORE_SCHEMA.sql + EVENT_RECOVERY.sql); pass connection via OPC_TEST_DSN.
No live vendor, content, or network effect. Fixture creates a fresh tenant.
"""
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4
import psycopg


def run(dsn):
    company,org,reader,stream,event=(uuid4() for _ in range(5))
    def ctx(c):
        c.execute('SET LOCAL search_path=opc,pg_catalog')
        c.execute("SELECT set_config('app.company_id',%s,true)",(str(company),))
    with psycopg.connect(dsn) as c:
        ctx(c); c.execute("INSERT INTO company VALUES (%s,'fixture')",(company,))
        c.execute("INSERT INTO organization(company_id,id,name) VALUES (%s,%s,'fixture')",(company,org))
        c.execute("INSERT INTO principal(company_id,id,org_id,kind) VALUES (%s,%s,%s,'service')",(company,reader,org))
        c.execute("INSERT INTO subscription_stream VALUES(%s,%s,%s,'open',repeat('0',64),'scope','test','filter','facts',1,0,0,0,now()+interval '1 day')",(company,stream,reader))
        baseline=uuid4()
        c.execute("INSERT INTO subscription_baseline VALUES (%s,%s,%s,'snap',%s,NULL,'manifest',1)",(company,stream,baseline,uuid4()))
        c.execute("INSERT INTO baseline_page VALUES (%s,%s,1,'empty',repeat('0',64))",(company,baseline))
        c.execute("INSERT INTO outbox(company_id,id,source_sequence,event_type,aggregate_id,aggregate_version,payload) VALUES(%s,%s,1,'example',%s,5,'{}')",(company,event,org))
    ready=Barrier(2)
    def replay(_):
        with psycopg.connect(dsn) as c:
            ctx(c); ready.wait(timeout=10)
            return c.execute("SELECT map_stream_event(%s,%s,1,%s,'{}')",(company,stream,event)).fetchone()[0]
    with ThreadPoolExecutor(max_workers=2) as pool: assert list(pool.map(replay,range(2)))==[1,1]
    with psycopg.connect(dsn) as c:
        ctx(c); assert c.execute('SELECT scanned_source,last_visible FROM subscription_stream WHERE company_id=%s AND stream_id=%s',(company,stream)).fetchone()==(1,1)
        assert c.execute('SELECT count(*) FROM stream_delivery WHERE company_id=%s AND stream_id=%s',(company,stream)).fetchone()==(1,)
    print('two concurrent projector transactions: one mapping, one visible sequence, same replay result')

if __name__=='__main__': run(os.environ['OPC_TEST_DSN'])
