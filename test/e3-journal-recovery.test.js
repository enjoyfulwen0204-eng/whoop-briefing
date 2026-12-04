import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts,callbackFor} from './e3JournalFixture.js';
import {createStage7Development} from '../src/stage7Development.js';
import {dailyBatch} from '../src/stage7DailyBatch.js';
import {stage7Fixture} from './stage7Fixture.js';
import {createUpdateProcessor} from '../src/bot/updateProcessor.js';

test('expired batch parents fence every child button even with later child expiry',async t=>{
 const f=await batchFixture(t),callback=callbackFor(f.first,'Yes');
 await f.db.raw.execute({sql:'UPDATE quick_action_interactions SET expires_at=? WHERE user_id=? AND interaction_id=?',args:['2026-09-18T00:00:00Z','a',f.root.interaction_id]});
 assert.match((await f.companion.handle({user:f.user,chatId:'123',callback})).text,/expired/);assert.equal((await activeFacts(f)).length,0);
});

test('legacy CONFIRM capability still saves its accepted answer once after the immediate-save rollout',async t=>{
 const f=await stage7Fixture(t),c=f.companion;await f.db.setLocale('a','en',{now:f.core.now()});
 const actor=await c.interactions.authenticate({user:f.user,chatId:'123'});
 const issued=await c.interactions.issue(actor,{category:'alcohol',targetDate:'2026-09-18'});
 const legacy=await c.interactions.update(actor,issued.row,{state:'CONFIRM',selected_choice:'YES'});
 await c.interactions.bind(actor,legacy.interaction_id,42);
 const card=await c.card(actor,await c.interactions.read('a',legacy.interaction_id)),callback=callbackFor(card,'Confirm','legacy-confirm');
 assert.equal((await activeFacts(f)).length,0);
 const saved=await c.handle({user:f.user,chatId:'123',callback});assert.match(saved.text,/Recorded.*Yes/);
 assert.equal((await activeFacts(f)).length,1);assert.equal((await activeFacts(f))[0].answer_polarity,'YES');
 assert.match((await c.handle({user:f.user,chatId:'123',callback})).text,/expired/);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,1);
});

test('direct-answer accepted intent survives crash before fact write and advances cursor atomically on recovery',async t=>{
 const f=await batchFixture(t),callback=callbackFor(f.first,'Yes','durable-answer');
 const resolved=await f.companion.interactions.resolve(f.actor,callback),row=resolved.row;
 await f.companion.interactions.update(f.actor,row,{state:'CONFIRM',selected_choice:'YES',correction_key:resolved.receipt,
  diagnostics_json:JSON.stringify({...JSON.parse(row.diagnostics_json),directAnswer:{tokenRevision:row.revision,action:'YES'},afterSave:null})});
 assert.equal((await activeFacts(f)).length,0);
 const restarted=await f.restart(),c=await createStage7Development({...restarted,db:f.db});
 await c.resumePending({user:f.user,chatId:'123'});assert.equal((await activeFacts(f)).length,1);
 const root=await c.interactions.read('a',f.root.interaction_id);assert.equal(dailyBatch(root).index,1);
 assert.match((await c.card(await c.interactions.authenticate({user:f.user,chatId:'123'}),root)).text,/2\/3/);
 await c.resumePending({user:f.user,chatId:'123'});assert.equal((await activeFacts(f)).length,1);
});

test('sickness YES is a registered answer and never an emergency symptom reply',async t=>{
 const f=await batchFixture(t,{topics:['sickness','alcohol','stress'],trackingTopics:['sickness']}),sent=[],acks=[];
 const processor=createUpdateProcessor({db:f.db,now:f.core.now,resolveUser:chatId=>f.db.resolveUserByChatId(chatId),
  stage7Inbound:async input=>{const reply=await f.companion.handle(input);return reply?{handled:true,reply}:null;},
  stage7Reply:async({user,chatId,reply})=>f.companion.card(await f.companion.interactions.authenticate({user,chatId}),await f.companion.interactions.read(user.id,reply.stage7InteractionId)),
  handleMessage:async()=>assert.fail('registered sickness answer must bypass natural language'),
  answerCallback:async id=>acks.push(id),
  sendReply:async({reply})=>{sent.push(reply);return {sent:true,messageId:Number(reply.editMessageId)};},
 });
 const callback=callbackFor(f.first,'Yes','sickness-yes');
 const outcome=await processor.processUpdate({update_id:14401,callback_query:callback});
 assert.equal(outcome.outcome,'processed');assert.equal(sent.length,1);assert.ok(acks.includes(callback.id));
 const result=sent[0];assert.equal(result.editMessageId,f.first.editMessageId);
 assert.match(result.text,/2\/3/);assert.doesNotMatch(result.text,/emergency|urgent|119|911|緊急|cấp cứu/i);
 const facts=await activeFacts(f);assert.equal(facts.length,1);assert.equal(facts[0].category,'sickness');
});

test('direct note staged before a crash is recovered by the same text retry without another fact or lost batch position',async t=>{
 const f=await batchFixture(t);let card=await f.tap(f.first,'Yes');
 const original=(await activeFacts(f))[0];card=await f.tap(card,'Add note');
 const faulty=await createStage7Development({...f,stores:{...f.stores,journal:{...f.stores.journal,
  correctTrusted:async()=>{throw Error('SYNTHETIC_CRASH_BEFORE_NOTE_WRITE');},
 }}});
 const input={user:f.user,chatId:'123',text:'Synthetic retryable note',updateId:9090};
 await assert.rejects(faulty.handleNote(input),/SYNTHETIC_CRASH_BEFORE_NOTE_WRITE/);
 const staged=(await f.db.raw.execute("SELECT * FROM quick_action_interactions WHERE state='CONFIRM' AND json_extract(diagnostics_json,'$.directNote')=1")).rows;
 assert.equal(staged.length,1);assert.equal(staged[0].note,input.text);assert.ok(staged[0].correction_key);
 assert.equal((await activeFacts(f))[0].note,null);assert.equal((await activeFacts(f))[0].revision,original.revision);
 const restarted=await f.restart(),c=await createStage7Development({...restarted,db:f.db});
 const reply=await c.handleNote(input);assert.match(reply.text,/2\/3/);assert.equal(reply.editMessageId,f.first.editMessageId);
 const facts=await activeFacts(f);assert.equal(facts.length,1);assert.equal(facts[0].logical_fact_id,original.logical_fact_id);
 assert.equal(facts[0].revision,original.revision+1);assert.equal(facts[0].note,input.text);
 assert.equal((await f.db.raw.execute("SELECT count(*) n FROM journal_events")).rows[0].n,2);
 const replay=await c.handleNote(input);assert.match(replay.text,/2\/3/);assert.equal(replay.editMessageId,reply.editMessageId);
 assert.equal((await activeFacts(f))[0].revision,original.revision+1);
 assert.equal(dailyBatch(await c.interactions.read('a',f.root.interaction_id)).index,1);
 await c.handle({user:f.user,chatId:'123',callback:callbackFor(replay,'Add note','next-note-edit')});
 const changed=await c.handleNote({...input,text:'Synthetic later note',updateId:9091});assert.match(changed.text,/2\/3/);
 assert.equal((await activeFacts(f)).length,1);assert.equal((await activeFacts(f))[0].revision,original.revision+2);
 assert.equal((await activeFacts(f))[0].note,'Synthetic later note');
});
