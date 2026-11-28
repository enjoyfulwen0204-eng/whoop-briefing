import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createFamilySharing} from '../src/familySharing.js';
import {familyConfiguration} from '../src/familySharingStore.js';
import {isFamilyCallback} from '../src/familySharingUi.js';
import {isSettingsCallback} from '../src/bot/settings.js';
import {configurationProof} from '../src/phase4ExecutionStore.js';
import {publicBetaConfiguration} from '../src/publicBetaConfig.js';
import {fixture,monday} from './familySharingFixture.js';

test('default off, bounded group, immutable Recovery/Advanced modes and configuration binding',()=>{
 assert.equal(createFamilySharing({}),null);
 assert.throws(()=>familyConfiguration({FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:'a,a'}),/FAMILY_CONFIG_INVALID/);
 const keys={lookup:x=>JSON.stringify(x)},env={PHASE4_RELEASE_SHA:'a'.repeat(40)};
 const p=configurationProof(keys,publicBetaConfiguration(env),env,'a'.repeat(40));
 assert.notEqual(configurationProof(keys,publicBetaConfiguration(env),{...env,FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:'a,b'},'a'.repeat(40)),p);
 const source=readFileSync(new URL('../src/familySharing.js',import.meta.url),'utf8');
 assert.doesNotMatch(source,/stage8|\.compute\(|\.persist\(|getJournal|deleteTokens|migrate\(/i);
});
test('no consent: no health read, summary, sender or new consent; out-of-group excluded',async t=>{
 const f=await fixture(t);let reads=0;
 for(const m of ['getSleeps','getRecoveries','getRecentProactiveEvents'])t.mock.method(f.db,m,async()=>{reads++;throw Error('MUST_NOT_READ');});
 await f.db.createUser({id:'outsider',displayName:'PRIVATE_OUTSIDER',status:'ACTIVE',timezone:'Asia/Taipei'});
 await f.app.tick();assert.equal(reads,0);assert.equal(f.sent.length,0);assert.equal(f.calculations.length,0);
 const reply=await f.open('a');assert.doesNotMatch(JSON.stringify(reply),/PRIVATE_OUTSIDER/);
 const view=await f.click('a',reply,'sharing');assert.equal(view.replyMarkup.inline_keyboard.flat().filter(x=>x.text.startsWith('👤')).length,1);
 assert.deepEqual((await f.app.store.state()).grants,{});
});

test('erasure rehearsal preview uses actual consent and renderers without deliveries or KV writes',async t=>{
 const f=await fixture(t);f.health();
 await f.change('a','b','daily');await f.change('a','b','weekly');
 const state=async()=>(await f.db.raw.execute('SELECT * FROM telegram_state ORDER BY key')).rows;
 const before=await state(),preview=await f.app.previewReadOnly(),recipient=preview.find(r=>r.recipient==='b');
 assert.match(recipient.daily,/Recovery 78\.0%/);assert.match(recipient.weekly,/72\.0%/);
 assert.deepEqual(preview.find(r=>r.recipient==='a'),{recipient:'a',daily:null,weekly:null});
 assert.deepEqual(await state(),before);assert.equal(f.sent.length,0);
 assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_NEVER_SHARE/);
 await f.change('a','b','daily',false);assert.equal((await f.app.previewReadOnly()).find(r=>r.recipient==='b').daily,null);
});
test('real UI consent/revoke, mutes, expired/foreign/replayed/message-substituted callbacks; all locales icons',async t=>{
 const f=await fixture(t);
 for(const locale of ['zh-TW','vi','en']){
  await f.db.setLocale('a',locale);let reply=await f.open('a');reply=await f.click('a',reply,'sharing');reply=await f.click('a',reply,'s1');
  for(const b of reply.replyMarkup.inline_keyboard.flat()){assert.match(b.text,/^[\p{Extended_Pictographic}\p{Regional_Indicator}]/u);assert.ok(Buffer.byteLength(b.callback_data)<=64);assert.ok(isFamilyCallback(b.callback_data));assert.ok(isSettingsCallback(b.callback_data));}
  const original=reply;reply=await f.click('a',reply,'g10');
  assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'a','b','daily'),true);
  assert.equal((await f.click('a',original,'g10')).familyGuard,undefined);
  assert.equal((await f.click('a',reply,'g10',{messageId:999})).familyGuard,undefined);
  const foreign=await f.app.ui.handle({...await f.input('b'),callback:{data:reply.replyMarkup.inline_keyboard[0][0].callback_data,message:{message_id:90}}});assert.equal(foreign.familyGuard,undefined);
  reply=await f.click('a',reply,'g10');assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'a','b','daily'),false);
 }
 let reply=await f.open('b');reply=await f.click('b',reply,'tracking');reply=await f.click('b',reply,'f0');
 await f.change('a','b');reply=await f.click('b',reply,'m01');assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'a','b','daily'),false);
 f.setTime('2026-11-02T03:30:00Z');assert.equal((await f.click('b',reply,'m01')).familyGuard,undefined);
});
test('signed state tampering, group changes and lifecycle/auth/privacy changes fail closed',async t=>{
 const f=await fixture(t);await f.change('a','b');
 await f.db.raw.execute("UPDATE user_whoop_tokens SET auth_generation=auth_generation+1 WHERE user_id='a'");
 assert.equal(f.app.store.allowed(await f.app.store.state(),await f.rows(),'a','b','daily'),false);
 const raw=JSON.parse(await f.db.getState(f.app.store.key('consent')));raw.body.revision++;
 await f.db.setState(f.app.store.key('consent'),JSON.stringify(raw));await assert.rejects(f.app.store.state(),/FAMILY_STATE_INVALID/);
 f.environment.FAMILY_GROUP_USER_IDS='a,b,c';await assert.rejects(f.app.store.members(),/FAMILY_CONFIG_FENCED/);
});
test('11:00 Taipei daily, shared calculation once per source for all recipients, minimal private projection, no resend',async t=>{
 const f=await fixture(t,{third:true}),reads=f.health();await f.change('a','b');await f.change('a','c');
 f.setTime('2026-11-02T02:59:59Z');await f.app.tick();assert.equal(f.sent.length,0);assert.equal(reads(),0);
 f.setTime(monday);await f.app.tick();assert.equal(f.sent.length,2);assert.equal(reads(),2);assert.deepEqual(f.calculations,['a']);
 for(const item of f.sent){assert.match(item.reply.text,/🟢.*Recovery 78.0%.*7.2h.*82.*參考值/);assert.doesNotMatch(JSON.stringify(item),/PRIVATE_NEVER_SHARE|Journal|question|private_note|raw_json/);}
 await f.app.tick();assert.equal(f.sent.length,2);assert.equal(reads(),2);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM proactive_events')).rows[0].n,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,0);
});
test('daily title names 11:00 in the recipient language',async t=>{
 for(const [locale,expected] of [['zh-TW','👨‍👩‍👧 家人今日狀況（11:00）'],['en','👨‍👩‍👧 Family today (11:00 Taipei)'],['vi','👨‍👩‍👧 Gia đình hôm nay (11:00 Đài Bắc)']]){
  const f=await fixture(t);f.health();
  await f.change('a','b');await f.db.setLocale('b',locale);
  await f.app.tick();assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].reply.text.split('\n')[0],expected);
 }
});
test('09:30 delivery from an earlier release still fences every tick in the new window',async t=>{
 const f=await fixture(t),reads=f.health();await f.change('a','b');
 const id=f.keys.lookup(['family-delivery-v1','daily','b','2026-11-02']);
 await f.app.store.write('delivery',id,{status:'DELIVERED',at:'2026-11-02T01:30:00Z',deliveryIdentity:id,subjects:['b','a']});
 for(const at of ['2026-11-02T03:00:00Z','2026-11-02T04:10:00Z','2026-11-02T05:10:00Z']){
  f.setTime(at);await f.app.tick();
 }
 assert.equal(reads(),0);assert.equal(f.sent.length,0);
});
