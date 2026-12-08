import test from 'node:test';
import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';
import {addPrivacyLink} from '../src/phase4V22Backfill.js';

async function caseFixture(t){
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

test('an already-admitted Stage 7 correction through the common privacy API atomically replaces one answer, keeps history and is replay-safe',async t=>{
  const f=await caseFixture(t),p=await f.interrupt('No');
  assert.equal(p.operation_kind,'CORRECTION');assert.equal(p.source_update_id,null);
  const restarted=await f.restart(),control=await restarted.stores.captureControl('a');
  await assert.rejects(restarted.stores.privacy.redact(await restarted.stores.captureControl('b'),p.purge_id),/NOT_FOUND/);
  await Promise.all([restarted.stores.privacy.redact(control,p.purge_id),restarted.stores.privacy.redact(control,p.purge_id)]);
  await Promise.all([restarted.stores.privacy.complete(control,p.purge_id),restarted.stores.privacy.complete(control,p.purge_id)]);
  const facts=(await f.sql("SELECT logical_fact_id,revision,answer_polarity,content_state,fact_status FROM journal_events WHERE user_id='a' ORDER BY revision")).rows;
  assert.deepEqual(facts.map(r=>[r.logical_fact_id,r.revision,r.answer_polarity,r.content_state,r.fact_status]),[
    [f.fact.logical_fact_id,1,null,'REDACTED','SUPERSEDED'],[f.fact.logical_fact_id,2,'NO','PRESENT','ACTIVE']]);
  assert.equal((await f.sql("SELECT pending_purge_count FROM phase4_user_state WHERE user_id='a'")).rows[0].pending_purge_count,0);
  assert.equal(await f.metrics(),f.before);
});

test('legacy missing-answer DELETION requires the persisted single-question intent even through a direct privacy retry',async t=>{
  const f=await caseFixture(t),p=await f.interrupt('Not sure');
  assert.equal(p.operation_kind,'DELETION');
  const uid='a',id=p.purge_id;
  // Model the deployed older T0: it stored the existing signed command key but
  // predated the additional receipt for new single-answer control operations.
  await f.sql('UPDATE health_plaintext_purges SET replacement_receipt_id=NULL WHERE user_id=? AND purge_id=?',[uid,id]);
  const control=await f.stores.captureControl(uid);
  const staged=(await f.sql("SELECT interaction_id,selected_choice FROM quick_action_interactions WHERE user_id=? AND json_extract(diagnostics_json,'$.missingCorrection.logicalFactId')=?",[uid,f.fact.logical_fact_id])).rows[0];
  await f.sql("UPDATE quick_action_interactions SET selected_choice='SKIPPED' WHERE user_id=? AND interaction_id=?",[uid,staged.interaction_id]);
  await assert.rejects(f.stores.privacy.redact(control,id),/RETRACTION_INTENT_UNVERIFIED/);
  assert.equal(await f.metrics(),f.before);
  await f.sql("UPDATE quick_action_interactions SET selected_choice=?,diagnostics_json=json_set(diagnostics_json,'$.missingCorrection.logicalFactId',?) WHERE user_id=? AND interaction_id=?",[staged.selected_choice,'another-fact',uid,staged.interaction_id]);
  await assert.rejects(f.stores.privacy.redact(control,id),/RETRACTION_INTENT_UNVERIFIED/);
  await f.sql("UPDATE quick_action_interactions SET diagnostics_json=json_set(diagnostics_json,'$.missingCorrection.logicalFactId',?) WHERE user_id=? AND interaction_id=?",[f.fact.logical_fact_id,uid,staged.interaction_id]);
  await f.stores.privacy.redact(control,id,{requireJournalCorrection:true});await f.stores.privacy.complete(control,id);
  const prior=(await f.sql('SELECT privacy_artifact_id,fact_status,content_state,answer_polarity FROM journal_events WHERE user_id=? AND logical_fact_id=?',[uid,f.fact.logical_fact_id])).rows;
  assert.deepEqual(prior.map(r=>[r.privacy_artifact_id,r.fact_status,r.content_state,r.answer_polarity]),[[f.fact.privacy_artifact_id,'SUPERSEDED','REDACTED',null]]);
  assert.equal((await f.sql('SELECT 1 FROM journal_event_tombstones WHERE user_id=? AND logical_fact_id=?',[uid,f.fact.logical_fact_id])).rows.length,1);
  assert.equal(await f.metrics(),f.before);
});

test('explicit erasure still removes the fact and covered historical copies only for the requesting tenant',async t=>{
  const f=await caseFixture(t),control=await f.stores.captureControl('a');
  const options={logicalFactId:f.fact.logical_fact_id,idempotencyKey:'explicit-user-deletion'};
  const admitted=await f.stores.privacy.admit(control,{targetType:'JOURNAL_FACT',targetId:options.logicalFactId,idempotencyKey:options.idempotencyKey});
  // The old explicit T0 had no source_update_id or scope receipt either.
  // A bare purge ID or a different command cannot authorize its broad cleanup.
  await f.sql('UPDATE health_plaintext_purges SET replacement_receipt_id=NULL WHERE user_id=? AND purge_id=?',['a',admitted.purge_id]);
  await assert.rejects(f.stores.privacy.redact(control,admitted.purge_id),/RETRACTION_INTENT_UNVERIFIED/);
  await assert.rejects(f.stores.journal.remove(control,{...options,idempotencyKey:'another-command'}),/SUBJECT_PURGE_PENDING/);
  await assert.rejects(f.stores.privacy.redact(control,admitted.purge_id,{requireJournalCorrection:true}),/RETRACTION_INTENT_UNVERIFIED/);
  assert.equal(await f.metrics(),f.before);
  const purge=await f.stores.journal.remove(control,options);
  await f.stores.privacy.complete(control,purge.purgeId);
  assert.equal((await f.sql('SELECT 1 FROM journal_events WHERE user_id=? AND logical_fact_id=?',['a',f.fact.logical_fact_id])).rows.length,0);
  assert.deepEqual((await f.sql('SELECT user_id FROM healthspan_metrics ORDER BY user_id')).rows.map(r=>r.user_id),['b']);
});

test('an unregistered active analysis with an exact link leaves the correction acknowledged and records only its cause code',async t=>{
  const f=await caseFixture(t);
  const uid='a',control=await f.stores.captureControl(uid);
  const insight=await f.db.createInsight(uid,{insightType:'previous-analysis',subject:'unregistered',statement:'synthetic',status:'EMERGING'});
  const {privacy_artifact_id:artifact}=await f.db.getInsight(uid,insight);
  await addPrivacyLink(f.db.raw,{userId:uid,table:'health_insights',artifactId:artifact,
    sourceType:'JOURNAL_FACT',sourceId:f.fact.privacy_artifact_id,at:f.core.timestamp()});
  const purge=await f.interrupt('No');
  const before=(await f.sql("SELECT id,fact_status,content_state FROM journal_events WHERE user_id=? ORDER BY id",[uid])).rows;
  await assert.rejects(f.stores.privacy.redact(control,purge.purge_id),{code:'JOURNAL_LEGACY_REBUILD_UNAVAILABLE'});
  const state=await f.stores.privacy.status(control,purge.purge_id);
  assert.equal(state.state,'ADMITTED');assert.equal(state.last_error_code,'JOURNAL_LEGACY_REBUILD_UNAVAILABLE');
  assert.equal((await f.sql('SELECT pending_purge_count FROM phase4_user_state WHERE user_id=?',[uid])).rows[0].pending_purge_count,1);
  assert.equal((await f.sql('SELECT invalidated_at FROM health_insights WHERE user_id=? AND id=?',[uid,insight])).rows[0].invalidated_at,null);
  assert.deepEqual((await f.sql("SELECT id,fact_status,content_state FROM journal_events WHERE user_id=? ORDER BY id",[uid])).rows,before);
  assert.equal((await f.sql('SELECT 1 FROM health_purge_targets WHERE user_id=? AND purge_id=?',[uid,purge.purge_id])).rows.length,0);
});
