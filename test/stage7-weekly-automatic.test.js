import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './stage7WeeklyAutomaticFixture.js';
import {createSyntheticJournalTelegram,createStage7Dispatcher} from '../src/stage7Dispatcher.js';
import {JOURNAL_COPY} from '../src/stage7Registry.js';

test('weekly opt-in stays default-off and empty or unanswered weeks create no delivery',async t=>{
 const f=await fixture(t,{records:false,optIn:false});
 assert.equal((await f.prepare()).status,'DISABLED');
 await f.core.transaction(async()=>{const prefs=await f.companion.preferences(f.actor);await f.companion.changePreferences(f.actor,prefs,{weekly_enabled:1});});
 assert.equal((await f.prepare()).status,'NO_RECORDS');
 await f.companion.interactions.issue(f.actor,{kind:'DAILY',category:'alcohol',targetDate:'2026-09-20'});
 assert.equal((await f.prepare()).status,'INTERACTION_BUSY');
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_delivery_attempts')).rows[0].n,0);
});

test('explicit skipped Journal records remain missingness and global notification pause prevents delivery',async t=>{
 const f=await fixture(t,{records:false}),issued=await f.companion.interactions.issue(f.actor,{kind:'DAILY',category:'alcohol',targetDate:'2026-09-20'});
 let card=await f.companion.card(f.actor,issued.row);await f.tap(card,'Not sure');
 const p=await f.prepare();assert.equal(p.status,'PROPOSED');assert.equal(p.summary.daysRecorded,0);assert.equal(p.summary.responses.NOT_SURE,1);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
 await f.core.transaction(async()=>{const control=await f.core.captureControl('a'),prefs=await f.stores.preferences.read(control);await f.stores.preferences.update(control,prefs.preference_version,{notifications_paused:1});});
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 assert.equal((await f.prepare()).status,'NOTIFICATIONS_PAUSED');assert.equal((await dispatcher.dispatch({...f.request,deliveryId:p.deliveryId})).status,'NOTIFICATIONS_PAUSED');
 assert.equal((await f.read(p.deliveryId)).attempt_count,0);assert.equal(provider.calls.length,0);
});

for(const locale of ['zh-TW','en','vi'])test(`automatic weekly uses actual own completed-week counts with compact presentation in ${locale}`,async t=>{
 const f=await fixture(t,{locale}),proposal=await f.prepare(),row=await f.read(proposal.deliveryId);
 assert.equal(proposal.status,'PROPOSED');assert.equal(proposal.summary.daysRecorded,1);assert.equal(proposal.summary.responses.NOT_ASKED,7);
 assert.equal(row.kind,'WEEKLY');assert.equal(row.execution_mode,'SHADOW');assert.equal(row.interaction_id,null);
 assert.equal(row.state,'PROPOSED');assert.equal(row.attempt_count,0);
 const schedule=JSON.parse(row.schedule_json);assert.equal(schedule.weekStart,'2026-09-14');assert.equal(schedule.weekEnd,'2026-09-20');
 assert.equal(schedule.enrollment.state,'READY');assert.equal(row.expires_at,'2026-09-23T16:00:00.000Z');
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 const result=await dispatcher.dispatch({...f.request,deliveryId:row.delivery_id});
 assert.equal(result.status,'DELIVERED');assert.equal(result.deliveredNow,true);
 assert.match(provider.calls[0].text,/9\/14–9\/20/);assert.equal(provider.calls[0].text.includes(JOURNAL_COPY[locale].missing),false);
 assert.equal(provider.calls[0].text.includes('undefined'),false);assert.deepEqual(provider.calls[0].replyMarkup,{inline_keyboard:[]});
 assert.equal((await f.read(row.delivery_id)).message_id,result.messageId);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,1);
});

test('unattempted manual reservation is reused, concurrent automatic preparation and delivery own one real attempt',async t=>{
 const f=await fixture(t,{optIn:false}),manual=await f.companion.weekly.prepare(f.actor);
 await f.core.transaction(async()=>{const prefs=await f.companion.preferences(f.actor);await f.companion.changePreferences(f.actor,prefs,{weekly_enabled:1});});
 const prepared=await Promise.all([f.prepare(),f.prepare()]);assert.ok(prepared.every(p=>p.deliveryId===manual.deliveryId));
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 await Promise.all([dispatcher.dispatch({...f.request,deliveryId:manual.deliveryId}),dispatcher.dispatch({...f.request,deliveryId:manual.deliveryId})]);
 assert.equal(provider.calls.length,1);assert.equal((await f.prepare()).status,'DELIVERED');
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,1);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_delivery_attempts')).rows[0].n,1);
 const other=await f.db.getUser('b');assert.equal((await dispatcher.dispatch({user:other,chatId:'456',deliveryId:manual.deliveryId})).status,'NOT_FOUND');
});

test('quiet hours and incomplete/missing-current-Morning windows defer without consuming a week or attempt',async t=>{
 const f=await fixture(t),p=await f.prepare(),provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,provider});
 f.setTime('2026-09-21T14:10:00Z');
 assert.equal((await dispatcher.dispatch({...f.request,deliveryId:p.deliveryId})).status,'QUIET_HOURS');
 f.setTime('2026-09-22T00:59:00Z');assert.equal((await f.prepare()).status,'NOT_DUE');
 f.setTime('2026-09-22T04:10:00Z');assert.equal((await f.prepare()).status,'BRIEF_NOT_CONFIRMED');
 await f.brief();const again=await f.prepare();assert.equal(again.deliveryId,p.deliveryId);
 assert.equal((await f.read(p.deliveryId)).attempt_count,0);assert.equal(provider.calls.length,0);
 f.setTime('2026-09-24T04:10:00Z');assert.equal((await f.prepare()).status,'NOT_DUE');
});
