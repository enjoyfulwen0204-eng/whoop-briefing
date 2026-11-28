import test from 'node:test';
import assert from 'node:assert/strict';
import {createFamilySharing,familyDue,familyLight} from '../src/familySharing.js';
import {fixture,monday} from './familySharingFixture.js';

test('daily no data shows white; consent revocation immediately suppresses future delivery',async t=>{
 const f=await fixture(t);await f.change('a','b');t.mock.method(f.db,'getSleeps',async()=>[]);t.mock.method(f.db,'getRecoveries',async()=>[]);
 await f.app.tick();assert.match(f.sent[0].reply.text,/⚪.*今天還沒有資料/);assert.equal(f.calculations.length,0);
 await f.change('a','b','daily',false);f.setTime('2026-11-03T03:00:00Z');await f.app.tick();assert.equal(f.sent.length,1);
 assert.deepEqual([undefined,67,66,34,33].map(familyLight),['⚪','🟢','🟡','🟡','🔴']);
});
test('weekly 08:59/09:00 Taipei independent of Vietnam recipient; previous two complete weeks',async t=>{
 const f=await fixture(t);f.health();await f.change('a','b','weekly');await f.db.updateUser('b',{timezone:'Asia/Ho_Chi_Minh'});
 f.setTime('2026-11-02T00:59:59Z');await f.app.tick();assert.equal(f.sent.length,0);
 f.setTime('2026-11-02T01:00:00Z');await f.app.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0].reply.text,/72.0% ↗.*8.0h ↗/);assert.equal(f.calculations.length,0);
 assert.equal(familyDue(new Date('2026-11-03T01:00:00Z'),'weekly'),true);
 for(const at of ['2026-11-03T01:00:00Z','2026-11-04T01:00:00Z']){f.setTime(at);await f.app.tick();assert.equal(f.sent.length,1,'same Monday identity survives catch-up');}
});
test('daily expires at 13:30 Taipei; weekly catch-up ends Thursday; invitations are not daily summaries',async t=>{
 for(const [at,due] of [['2026-11-02T02:59:59Z',false],[monday,true],['2026-11-02T05:29:59Z',true],['2026-11-02T05:30:00Z',false],['2026-11-02T13:00:00Z',false]])assert.equal(familyDue(new Date(at),'daily'),due);
 for(const [at,due] of [['2026-11-02T00:59:59Z',false],['2026-11-02T01:00:00Z',true],['2026-11-03T01:00:00Z',true],['2026-11-04T13:00:00Z',true],['2026-11-05T01:00:00Z',false]])assert.equal(familyDue(new Date(at),'weekly'),due);
 const f=await fixture(t,{at:'2026-11-02T05:30:00Z'}),reads=f.health(),logs=[];await f.change('a','b');
 t.mock.method(console,'log',line=>logs.push(JSON.parse(line)));
 assert.ok((await f.app.tick()).results.some(r=>r.status==='WINDOW_CLOSED'));assert.equal(f.sent.length,0);assert.equal(reads(),0);
 const missed=logs.filter(r=>r.event==='family_daily_window_missed');assert.equal(missed.length,1);assert.equal(missed[0].user,f.keys.lookup(['companion-diagnostic-user-v1','b']));
 let reply=await f.open('a');reply=await f.click('a',reply,'tracking');reply=await f.click('a',reply,'invites');await f.click('a',reply,'i1');
 await f.app.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0].reply.text,/預設不分享/);
});
test('first weekly send on Tuesday is not resent Wednesday; 13:30 reached during preparation suppresses daily',async t=>{
 const f=await fixture(t,{at:'2026-11-03T01:00:00Z'});f.health();await f.change('a','b','weekly');
 await f.app.tick();assert.equal(f.sent.length,1);f.setTime('2026-11-04T01:00:00Z');await f.app.tick();assert.equal(f.sent.length,1);
 await f.change('a','b','daily');f.setTime('2026-11-02T05:29:59Z');
 t.mock.method(f.db,'getSleeps',async()=>{f.setTime('2026-11-02T05:30:00Z');return [];});await f.app.tick();assert.equal(f.sent.length,1);
});
test('quiet floor, extended quiet and pause defer daily without consuming its delivery barrier',async t=>{
 const f=await fixture(t);f.health();await f.change('a','b');await f.db.updateUser('b',{timezone:'Europe/London'});
 await f.app.tick();assert.equal(f.sent.length,0);
 await f.db.updateUser('b',{timezone:'Asia/Taipei'});await f.db.raw.execute("UPDATE user_notification_preferences SET notifications_paused=1 WHERE user_id='b'");
 await f.app.tick();assert.equal(f.sent.length,0);
 await f.db.raw.execute("UPDATE user_notification_preferences SET notifications_paused=0 WHERE user_id='b'");await f.app.tick();assert.equal(f.sent.length,1);
});
test('invitation is consent-free, quiet deferred, recipient alone can allow, existing pending Settings untouched',async t=>{
 const f=await fixture(t,{at:'2026-11-01T15:10:00Z'});await f.db.setState('synthetic-pending-name','DO_NOT_CHANGE');
 let reply=await f.open('a');reply=await f.click('a',reply,'tracking');reply=await f.click('a',reply,'invites');await f.click('a',reply,'i1');
 await f.app.tick();assert.equal(f.sent.length,0);assert.deepEqual((await f.app.store.state()).grants,{});
 f.setTime('2026-11-02T00:10:00Z');await f.app.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0].reply.text,/預設不分享/);
 const invitation=f.sent[0].reply;const out=await f.click('b',invitation,'g00',{messageId:1});assert.ok(out.familyGuard);
 assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'b','a','daily'),true);
 assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'a','b','daily'),false);
 assert.equal(await f.db.getState('synthetic-pending-name'),'DO_NOT_CHANGE');
});
test('B4 only, once per pair/day, quiet deferred, original answers never shared, no recipient quota',async t=>{
 const f=await fixture(t,{at:'2026-11-01T23:10:00Z'});await f.change('a','b','alert');
 const events=[{id:1,policyVersion:'body-energy-v1',decision:'NOTIFY',lifecycleGeneration:1,healthDate:'2026-11-02',createdAt:'2026-11-01T23:00:00Z',signals:[]},
  {id:2,policyVersion:'proactive-policy-v1',decision:'ASK_CONTEXT',lifecycleGeneration:1,healthDate:'2026-11-02',createdAt:'2026-11-01T23:00:00Z',signals:[{metric:'hrv',direction:'low',value:40}],messageText:'PRIVATE_ANSWER',journalEventId:123}];
 let reads=0;t.mock.method(f.db,'getRecentProactiveEvents',async()=>{reads++;return events;});
 await f.app.tick();assert.equal(f.sent.length,0);assert.equal(reads,0);
 f.setTime('2026-11-02T00:10:00Z');await f.app.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0].reply.text,/HRV/);assert.doesNotMatch(JSON.stringify(f.sent),/PRIVATE_ANSWER|40|journalEventId/);
 await f.app.tick();assert.equal(f.sent.length,1);
 await f.change('a','b','alert',false);f.setTime('2026-11-03T00:10:00Z');await f.app.tick();assert.equal(f.sent.length,1);
});
test('lost ACK, failed commit and simultaneous ticks never grant duplicate sends or clear existing receipts',async t=>{
 const f=await fixture(t);f.health();await f.change('a','b');
 const app=createFamilySharing({db:f.db,keys:f.keys,environment:f.environment,now:f.now,bodyEnergyFactory:async()=>({inspect:async()=>({calculation:{quality_state:'NO_DATA'}})}),send:async()=>{f.sent.push('ATTEMPT');throw Error('PRIVATE_NETWORK_ERROR');}});
 const values=await Promise.allSettled([app.tick(),app.tick()]);assert.equal(values.filter(v=>v.status==='rejected').length,1);assert.equal(f.sent.length,1);
 await app.tick();assert.equal(f.sent.length,1);
 const valuesInDb=(await f.db.raw.execute("SELECT value FROM telegram_state WHERE key LIKE 'family:%'")).rows.map(r=>r.value).join('');
 assert.match(valuesInDb,/DELIVERY_STARTED/);assert.doesNotMatch(valuesInDb,/PRIVATE_NETWORK_ERROR|Recovery 78/);
});
