import test from 'node:test';
import assert from 'node:assert/strict';
import {createFamilySharing} from '../src/familySharing.js';
import {createFamilyStore} from '../src/familySharingStore.js';
import {createSettings} from '../src/bot/settings.js';
import {createUpdateProcessor} from '../src/bot/updateProcessor.js';
import {createExecutionBudget,withExecutionBudget} from '../src/executionBudget.js';
import {runCompanionStep} from '../src/companionStep.js';
import {createStage7Runtime} from '../src/stage7Runtime.js';
import {bodyInput,seedBodyInput} from './bodyEnergyFixture.js';
import {createOnDemandBodyEnergy} from '../src/onDemandBodyEnergy.js';
import {fixture} from './familySharingFixture.js';

test('budget defers before queries; recoverable family errors isolate all three steps, other errors still fail',async t=>{
 const f=await fixture(t),budget=createExecutionBudget({budgetMs:1000});let calls=0;t.mock.method(f.db.raw,'execute',async()=>{calls++;throw Error('NO_QUERY_EXPECTED');});
 try{const result=await withExecutionBudget(budget,()=>f.app.tick());assert.equal(result.status,'DEFERRED_BUDGET');assert.equal(calls,0);}finally{budget.close();}
 for(const step of ['family_daily','family_alert','family_weekly']){
  const args={db:{processingTransactionActive:()=>false},keys:f.keys,userId:'a',step};
  assert.deepEqual(await runCompanionStep({...args,run:()=>{throw Object.assign(Error('PRIVATE'),{code:'PHASE4_SOURCE_NOT_FOUND'});}}),{status:'SKIPPED'});
  await assert.rejects(runCompanionStep({...args,run:()=>{throw Object.assign(Error('PRIVATE'),{code:'UNRELATED_FAILURE'});}}),e=>e.code==='UNRELATED_FAILURE');
 }
});
test('shared inbound transport admits family callback; emergency intercept remains before all family handlers',async t=>{
 const f=await fixture(t);let calls=0;const messages=[],settings=createSettings({db:f.db,now:f.now});
 const processor=createUpdateProcessor({db:f.db,now:f.now,resolveUser:id=>f.db.resolveUserByChatId(id),
  handleMessage:async input=>{calls++;return await f.app.ui.handle(input)??await settings(input);},
  sendReply:f.app.ui.wrapSender(async x=>{messages.push(x.reply);return {sent:true,messageId:90};}),answerCallback:async()=>{}});
 await processor.processUpdate({update_id:900,message:{message_id:1,from:{id:101},chat:{id:101,type:'private'},text:'我不是没有胸痛'}});
 assert.equal(calls,0);assert.match(messages[0].text,/急救/);
 const menu=await f.open('a'),data=menu.replyMarkup.inline_keyboard.flat().find(b=>b.callback_data.endsWith('.sharing')).callback_data;
 const result=await processor.processUpdate({update_id:901,callback_query:{id:'synthetic',from:{id:101},data,message:{message_id:90,chat:{id:101,type:'private'}}}});
 assert.equal(result.outcome,'processed');assert.equal(calls,1);assert.match(messages.at(-1).text,/分享授權/);
});

test('Settings composition retains both Stage 7 and family callback authority at actual send boundary',async t=>{
 const f=await fixture(t),stage7=await createStage7Runtime({db:f.db,keys:f.keys,env:{telegramBotToken:'SYNTHETIC'},environment:{STAGE7_COMPANION:'on',STAGE7_COMPANION_USER_IDS:'a',PHASE4_BETA_PILOT_USER_ID:'a'},now:f.now});
 const input=await f.input('a'),settings=createSettings({db:f.db,now:f.now});
 let reply=await settings({...input,text:'/settings'});reply=await f.app.ui.decorate({...input,text:'/settings',reply});reply=await stage7.decorate({...input,text:'/settings',reply});
 assert.ok(reply.familySession);assert.ok(reply.stage7ReplyGuard);
 const sent=[];const sender=f.app.ui.wrapSender(x=>stage7.sendReply(async value=>{if(!await value.beforeSend())return {sent:false};sent.push(value.reply);return {sent:true,messageId:90};},x));
 assert.equal((await sender({...input,userId:'a',reply})).sent,true);assert.equal(sent.length,1);
 const control=await f.click('a',reply,'sharing');assert.ok(control.familyGuard);
});

test('consent revoked during summary preparation prevents any subsequent provider send',async t=>{
 const f=await fixture(t);f.health();await f.change('a','b');
 const original=f.db.getRecoveries;t.mock.method(f.db,'getRecoveries',async(...args)=>{const rows=await original(...args);await f.change('a','b','daily',false);return rows;});
 await f.app.tick();assert.equal(f.sent.length,0);
});

test('failed reservation transaction rolls back and never sends; fresh attempt succeeds',async t=>{
 const f=await fixture(t);f.health();await f.change('a','b');const original=f.db.setState;
 const mock=t.mock.method(f.db,'setState',async(...args)=>{if(String(args[1]).includes('DELIVERY_STARTED')){await original(...args);throw Object.assign(Error('SYNTHETIC_ROLLBACK'),{code:'SYNTHETIC_ROLLBACK'});}return original(...args);});
 await assert.rejects(f.app.tick(),/SYNTHETIC_ROLLBACK/);assert.equal(f.sent.length,0);
 mock.mock.restore();await f.app.tick();assert.equal(f.sent.length,1);
});

test('delivery barriers survive group edits; recoverable real family step does not stop later steps',async t=>{
 const f=await fixture(t);await f.change('a','b');
 const other=createFamilyStore({db:f.db,keys:f.keys,environment:{FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:'a,b,c'},now:f.now});
 assert.equal(f.app.store.key('delivery','stable'),other.key('delivery','stable'));assert.notEqual(f.app.store.key('consent'),other.key('consent'));
 t.mock.method(f.db,'getSleeps',async()=>{throw Object.assign(Error('PRIVATE'),{code:'PHASE4_SOURCE_NOT_FOUND'});});t.mock.method(f.db,'getRecoveries',async()=>[]);
 const result=await f.app.tick();const b=f.keys.lookup(['companion-diagnostic-user-v1','b']);
 assert.equal(result.results.find(r=>r.user===b&&r.step==='family_daily').status,'SKIPPED');
 assert.equal(result.results.find(r=>r.user===b&&r.step==='family_alert').status,'NO_CONSENT');
 assert.equal(result.results.find(r=>r.user===b&&r.step==='family_weekly').status,'NO_CONSENT');assert.equal(f.sent.length,0);
});

test('actual v33 source readers and unchanged on-demand Body calculator project synthetic health without storing results',async t=>{
 const f=await fixture(t),input=bodyInput({asOf:f.now().getTime()});
 for(const s of input.sources.sleep)s.total_sleep_milli=8*3600000;
 // Only this isolated synthetic database is seeded; never a production token.
 await f.db.raw.execute("DELETE FROM user_whoop_tokens WHERE user_id='a'");await seedBodyInput(f.db,input);
 const body=createOnDemandBodyEnergy({...f,environment:f.environment,now:f.now});
 const calculation=await body.inspect({userId:'a',requestedAt:f.now()});assert.ok(['AVAILABLE','LIMITED'].includes(calculation.calculation.quality_state));
 await f.change('a','b');let reads=0;const app=createFamilySharing({db:f.db,keys:f.keys,environment:f.environment,now:f.now,
  bodyEnergyFactory:async()=>({inspect:async request=>{reads++;return body.inspect(request);}}),send:async x=>{f.sent.push(x);return {message_id:1};}});
 const before=(await f.db.raw.execute('SELECT count(*) n FROM body_energy_results')).rows[0].n;
 await app.tick();assert.equal(f.sent.length,1);assert.equal(reads,1);assert.match(f.sent[0].reply.text,/Recovery 99.0%.*8.0h/);
 assert.ok(f.sent[0].reply.text.includes('🔋 '+calculation.calculation.value));
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM body_energy_results')).rows[0].n,before);
});
