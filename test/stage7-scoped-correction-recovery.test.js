import test from 'node:test';
import assert from 'node:assert/strict';
import {createStage7Development} from '../src/stage7Development.js';
import {createStage7Runtime} from '../src/stage7Runtime.js';
import {interruptedCorrection,journalEnrollment} from './stage7CorrectionFixture.js';
import {stage7Fixture} from './stage7Fixture.js';
import {batchFixture,callbackFor} from './e3JournalFixture.js';

for(const [entry,choice] of [['callback','No'],['/journal','Not sure']]){
  test(entry+' finishes the uniquely admitted single-answer correction exactly once',async t=>{
    const f=await interruptedCorrection(t,{choice});
    await f.allow();
    const input=entry==='callback'?{...f.actor,callback:f.callback}:{...f.actor,text:'/journal'};
    const environment=await journalEnrollment(f);
    const runtime=await createStage7Runtime({db:f.db,keys:f.keys,environment,env:{dryRun:true},now:f.now});
    const reply=await runtime.stage7Inbound({...input,updateId:8001});
    assert.equal(reply.handled,true);
    await f.verify();
    await runtime.stage7Inbound({...input,updateId:8001});
    await f.verify();
  });
}

test('withdrawing a missing answer invalidates its editable copies and pending weekly without changing acknowledged Telegram history or dependency links',async t=>{
  const f=await batchFixture(t);
  const card=await f.tap(f.first,'Not sure');
  const edit=await f.tap(card,'Edit');
  const original=(await f.db.raw.execute("SELECT interaction_id,privacy_artifact_id FROM quick_action_interactions WHERE state='NOT_SURE' AND category IS NOT NULL")).rows[0];
  const base=(await f.db.raw.execute("SELECT * FROM journal_prompt_deliveries WHERE kind='DAILY' AND state='DELIVERED'")).rows[0];
  const weekly={...base,delivery_id:f.core.newId(),semantic_key:f.core.newId(),occasion_key:null,kind:'WEEKLY',
    interaction_id:null,state:'PROPOSED',...f.companion.interactions.privacyFields(f.actor.state)};
  await f.companion.interactions.insert('journal_prompt_deliveries',weekly);
  await f.companion.interactions.link('journal_prompt_deliveries',weekly,'quick_action_interactions',original.privacy_artifact_id);
  await f.db.raw.execute(`INSERT INTO telegram_operations(update_id,result_json,committed_at,delivery_state,owner_user_id,
    privacy_artifact_id,source_linkage_state,content_state) VALUES(94011,'{}','synthetic','DELIVERED','a','delivered-missing-receipt','COMPLETE','PRESENT')`);
  await f.db.raw.execute({sql:`INSERT INTO phase4_source_links(user_id,artifact_type,artifact_id,artifact_execution_mode,
    source_type,source_id,source_execution_mode,relationship,linked_at)
    VALUES('a','telegram_operations','delivered-missing-receipt','SHARED','quick_action_interactions',?,'SHADOW','STAGE7_REPLY','synthetic')`,args:[original.privacy_artifact_id]});
  const op=async()=>(await f.db.raw.execute('SELECT * FROM telegram_operations WHERE update_id=94011')).rows[0];
  const countLinks=async()=>(await f.db.raw.execute({sql:`SELECT count(*) AS n FROM phase4_source_links
    WHERE user_id='a' AND source_type='quick_action_interactions' AND source_id=?`,args:[original.privacy_artifact_id]})).rows[0].n;
  const before=await op(),n=await countLinks();
  await f.tap(edit,'Retract');
  assert.deepEqual(await op(),before);
  assert.equal(await countLinks(),n);
  assert.equal((await f.db.raw.execute({sql:'SELECT state FROM journal_prompt_deliveries WHERE delivery_id=?',args:[weekly.delivery_id]})).rows[0].state,'SUPPRESSED');
  assert.equal((await f.companion.interactions.read('a',original.interaction_id)).state,'UNDONE');
  assert.equal(f.provider.calls.length,1);
});

test('an interrupted standalone Retract is recovered even when T1 already scrubbed the old edit row',async t=>{
  const f=await stage7Fixture(t);
  const actor={user:f.user,chatId:'123'};
  await f.db.setLocale('a','en',{now:f.core.now()});
  let card=await f.tap(await f.command(),'Alcohol');
  card=await f.tap(card,'No');
  card=await f.tap(card,'Edit');
  const callback=callbackFor(card,'Retract','standalone-undo');
  await f.db.raw.execute(`CREATE TEMP TRIGGER hold_t2 BEFORE UPDATE OF state ON health_plaintext_purges
    WHEN NEW.state='CACHE_CONFIRMED' BEGIN SELECT RAISE(ABORT,'synthetic stop'); END`);
  await assert.rejects(f.companion.handle({...actor,callback}));
  assert.equal((await f.db.raw.execute('SELECT state FROM health_plaintext_purges')).rows[0].state,'DB_REDACTED');
  await f.db.raw.execute('DROP TRIGGER hold_t2');
  await f.db.saveTokens('a',{accessToken:'synthetic-new-token',refreshToken:'synthetic-refresh',expiresAt:new Date(+f.core.now()+86400000),
    scope:'offline',whoopUserId:'synthetic'},{bumpAuthGeneration:true});
  const c=await createStage7Development({...f,...await f.restart()});
  assert.deepEqual(await c.recoverCorrection(actor),{status:'RECOVERED'});
  assert.equal((await f.db.raw.execute('SELECT state FROM health_plaintext_purges')).rows[0].state,'COMPLETE');
  assert.equal((await f.db.raw.execute('SELECT content_state FROM journal_events')).rows[0].content_state,'REDACTED');
  assert.equal((await f.db.raw.execute('SELECT count(*) AS n FROM journal_delivery_attempts')).rows[0].n,0);
});
