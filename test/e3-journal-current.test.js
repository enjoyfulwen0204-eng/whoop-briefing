import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts} from './e3JournalFixture.js';
import {JOURNAL_COPY} from '../src/stage7Registry.js';
import {createStage7ReplyAuthority} from '../src/stage7ReplyAuthority.js';

test('three dated questions edit one delivered message; immediate save, skip, progress and quota remain one delivery',async t=>{
 const f=await batchFixture(t);let card=f.first;
 assert.match(card.text,/Yesterday \(9\/18\).*3 quick questions/);assert.match(card.text,/1\/3/);
 assert.equal(card.replyMarkup.inline_keyboard.flat().length,4);
 const first=card;card=await f.tap(card,'Yes');assert.equal((await activeFacts(f)).length,1);
 assert.match(card.text,/Recorded.*Yes/);assert.match(card.text,/2\/3/);assert.doesNotMatch(card.text,/Confirm/);
 assert.match((await f.tap(first,'Yes')).text,/expired/);assert.equal((await activeFacts(f)).length,1);
 card=await f.tap(card,'No');assert.match(card.text,/3\/3/);assert.equal((await activeFacts(f)).length,2);
 card=await f.tap(card,'Skip');assert.match(card.text,/All 3 questions done/);assert.match(card.text,/Yes 1 days/);assert.match(card.text,/No 1 days/);
 assert.equal(card.editMessageId,f.first.editMessageId);assert.equal(f.provider.calls.length,1);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,1);
 assert.equal((await f.companion.prepareAfterBrief({user:f.user,chatId:'123',healthDay:'2026-09-19'})).status,'EXISTING');
 const auth=createStage7ReplyAuthority({...f,companion:f.companion}),actor=await f.companion.interactions.authenticate({user:f.user,chatId:'123'});
 const sealed=await auth.seal(actor,card);assert.equal(await auth.verify({user:f.user,chatId:'123',reply:sealed}),true);
 assert.equal((await f.db.raw.execute("SELECT count(*) n FROM journal_events WHERE user_id='b'")).rows[0].n,0);
});

for(const locale of ['zh-TW','en','vi'])test(`batch title, date and completion stay localized: ${locale}`,async t=>{
 let time=new Date('2026-09-19T13:30:00Z');const f=await batchFixture(t,{locale,now:()=>time});
 let card=f.first;assert.match(card.text,locale==='zh-TW'?/昨天（9\/18）3 個小問題/:locale==='vi'?/Hôm qua \(9\/18\).*3 câu hỏi nhỏ/:/Yesterday/);
 time=new Date('2026-09-19T16:15:00Z');card=await f.companion.card(f.actor,await f.readRoot());
 assert.doesNotMatch(card.text,/昨天|Yesterday|Hôm qua/);assert.match(card.text,/9\/18/);
 for(let i=0;i<3;i++)card=await f.tap(card,JOURNAL_COPY[locale].skip);
 assert.match(card.text,locale==='zh-TW'?/今天 3 題完成/:locale==='vi'?/xong 3 câu hỏi/:/All 3 questions done/);
});


test('caffeine YES is committed before optional time detail and detail revises rather than duplicates',async t=>{
 const f=await batchFixture(t,{topics:['caffeine','alcohol','stress'],trackingTopics:['caffeine']});let card=await f.tap(f.first,'Yes');
 assert.equal((await activeFacts(f)).length,1);assert.equal((await activeFacts(f))[0].subtype,null);
 assert.match(card.text,/last caffeine intake/);assert.doesNotMatch(card.text,/Confirm/);
 const before=card;card=await f.tap(card,'Evening');assert.match(card.text,/2\/3/);
 const facts=await activeFacts(f);assert.equal(facts.length,1);assert.equal(facts[0].subtype,'last_intake_evening');assert.equal(facts[0].revision,2);
 assert.match((await f.tap(before,'Evening')).text,/expired/);assert.equal((await activeFacts(f))[0].revision,2);
});
