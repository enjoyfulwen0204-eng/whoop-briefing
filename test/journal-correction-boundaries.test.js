import test from 'node:test';
import assert from 'node:assert/strict';
import {caseFixture} from './journalCorrectionTransactionFixture.js';
import {addPrivacyLink} from '../src/phase4V22Backfill.js';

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
