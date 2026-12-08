import test from 'node:test';
import assert from 'node:assert/strict';
import {caseFixture} from './journalCorrectionTransactionFixture.js';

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
