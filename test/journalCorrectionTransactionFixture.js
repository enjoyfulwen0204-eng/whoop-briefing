import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';
import {addPrivacyLink} from '../src/phase4V22Backfill.js';

export async function caseFixture(t){
  const f=await stage7Fixture(t);
  await f.db.setLocale('a','en',{now:f.core.now()});
  const question=await f.tap(await f.command(),'Alcohol');
  const saved=await f.tap(question,'Yes');
  const edit=await f.tap(saved,'Edit');
  const sql=(query,args=[])=>f.db.raw.execute({sql:query,args});
  const fact=(await sql("SELECT * FROM journal_events WHERE user_id='a' AND fact_status='ACTIVE'")).rows[0];
  for(const uid of ['a','b']){
    const artifact='historical-metric-'+uid;
    await sql(`INSERT INTO healthspan_metrics(user_id,calculated_at,metric_key,availability,privacy_artifact_id,content_state,source_linkage_state)
      VALUES (?,'2026-09-18','synthetic','AVAILABLE',?,'PRESENT','COMPLETE')`,[uid,artifact]);
    await addPrivacyLink(f.db.raw,{userId:uid,table:'healthspan_metrics',artifactId:artifact,
      sourceType:'TENANT_LEGACY',sourceId:uid,at:f.core.timestamp()});
  }
  await addPrivacyLink(f.db.raw,{userId:'a',table:'healthspan_metrics',artifactId:'historical-metric-a',
    sourceType:'JOURNAL_FACT',sourceId:fact.privacy_artifact_id,at:f.core.timestamp()});
  const metrics=async()=>JSON.stringify([
    (await sql('SELECT * FROM healthspan_metrics ORDER BY id')).rows,
    (await sql("SELECT * FROM phase4_source_links WHERE artifact_type='healthspan_metrics' ORDER BY user_id,source_type")).rows,
  ]);
  const before=await metrics();
  const interrupt=async action=>{
    await sql("CREATE TEMP TRIGGER simulate_failed_t1 BEFORE UPDATE ON main.journal_events BEGIN SELECT RAISE(ABORT,'synthetic-interruption'); END");
    await assert.rejects(f.tap(edit,action),/synthetic-interruption/);
    await sql('DROP TRIGGER simulate_failed_t1');
    const p=(await sql("SELECT * FROM health_plaintext_purges WHERE user_id='a' AND state='ADMITTED'")).rows;
    assert.equal(p.length,1);assert.equal(p[0].last_error_code,'JOURNAL_OLD_ANSWER_FAILED');assert.equal((await sql('SELECT 1 FROM health_purge_targets')).rows.length,0);
    assert.equal(await metrics(),before);
    return p[0];
  };
  return {...f,sql,fact,metrics,before,interrupt};
}
