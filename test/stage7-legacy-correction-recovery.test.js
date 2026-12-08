import test from 'node:test';
import assert from 'node:assert/strict';
import {recoverScheduledJournalCorrections} from '../src/scheduledJournalRecovery.js';
import {interruptedCorrection,journalEnrollment} from './stage7CorrectionFixture.js';

test('a relinked member can finish an already admitted withdrawal without applying the old missing choice to the new authorization',async t=>{
  let independentFact;
  const f=await interruptedCorrection(t,{choice:'Not sure',beforeCorrection:async fixture=>{
    const eventAt='2026-09-18T03:00:00.000Z',sourceText='caffeine at '+eventAt;
    const created=await fixture.stores.journal.create(await fixture.stores.captureControl('a'),{
      sourceEventKey:'independent-fact',sourceText,candidate:{category:'caffeine',eventAt,valueKind:'PRESENCE',exposureState:'EXPOSED',
        extractionConfidence:1,excerptStart:0,excerptEnd:sourceText.length}});
    independentFact=created.logicalFactId;
    assert.ok(independentFact);
  }});
  const staged=(await f.db.raw.execute(`SELECT interaction_id,auth_generation FROM quick_action_interactions WHERE user_id='a'
    AND state='CONFIRM' AND json_type(diagnostics_json,'$.missingCorrection')='object'`)).rows[0];
  await f.db.saveTokens('a',{accessToken:'synthetic-new-token',refreshToken:'synthetic-refresh',expiresAt:new Date(+f.now()+86400000),
    scope:'offline',whoopUserId:'synthetic'},{bumpAuthGeneration:true});
  const other=await f.stores.privacy.admit(await f.stores.captureControl('a'),{targetType:'JOURNAL_FACT',
    targetId:independentFact,idempotencyKey:'independent-explicit-delete',operationKind:'DELETION'});
  const environment=await journalEnrollment(f);
  const inputs={db:f.db,keys:f.keys,env:{dryRun:true},environment,now:f.now};
  await recoverScheduledJournalCorrections({...inputs,scheduledAt:f.now()});
  const first=(await f.command()).attempt;
  await assert.rejects(f.companion.handle({...f.actor,text:'/journal'}),/PHASE4_PURGE_FENCED/);
  assert.equal((await f.command()).attempt,first);
  assert.equal(await f.fence(),2);
  f.advance(3600000);await f.allow();
  await recoverScheduledJournalCorrections({...inputs,scheduledAt:f.now()});
  assert.equal(await f.fence(),1);
  assert.equal((await f.db.raw.execute({sql:'SELECT state FROM health_plaintext_purges WHERE user_id=? AND purge_id=?',args:['a',other.purge_id]})).rows[0].state,'ADMITTED');
  assert.equal((await f.command()).state,'COMPLETE');
  const draft=await f.companion.interactions.read('a',staged.interaction_id);
  assert.equal(draft.state,'UNDONE');assert.equal(draft.selected_choice,null);assert.equal(draft.content_state,'REDACTED');
  assert.equal((await f.db.raw.execute("SELECT count(*) n FROM journal_events WHERE fact_status='ACTIVE' AND category<>'caffeine'")).rows[0].n,0);
  assert.equal((await f.db.raw.execute({sql:"SELECT count(*) n FROM quick_action_interactions WHERE user_id='a' AND auth_generation>? AND state='NOT_SURE'",args:[staged.auth_generation]})).rows[0].n,0);
  assert.equal(f.provider.calls.length,1);
});

test('a prior T1 with no scoped witness is reported for review once and stays fenced',async t=>{
  const f=await interruptedCorrection(t);
  await f.allow();
  await f.db.raw.execute("UPDATE health_plaintext_purges SET state='DB_REDACTED',db_redacted_at='synthetic' WHERE user_id='a'");
  const lines=[];
  t.mock.method(console,'info',line=>lines.push(JSON.parse(line)));
  const before=await f.command();
  for(let i=0;i<2;i++)assert.deepEqual(await f.companion.recoverCorrection(f.actor),{status:'LEGACY_REDACTION_REQUIRES_REVIEW'});
  assert.deepEqual(await f.command(),before);
  assert.equal(lines.filter(e=>e.status==='LEGACY_REDACTION_REQUIRES_REVIEW').length,1);
  assert.equal(await f.fence(),1);
  assert.equal(f.provider.calls.length,1);
});
