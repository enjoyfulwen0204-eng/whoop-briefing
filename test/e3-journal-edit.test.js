import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts} from './e3JournalFixture.js';

test('previous answer revision and note resume same batch; stale next skip and cancelled edits cannot disrupt it',async t=>{
 const f=await batchFixture(t);let card=await f.tap(f.first,'Yes');const second=card;
 card=await f.tap(card,'Edit');assert.match(card.text,/1\/3/);
 assert.match((await f.tap(second,'Skip')).text,/expired/);
 card=await f.tap(card,'Cancel');assert.match(card.text,/2\/3/);
 card=await f.tap(card,'Edit');card=await f.tap(card,'No');assert.match(card.text,/2\/3/);
 assert.equal((await activeFacts(f))[0].answer_polarity,'NO');
 card=await f.tap(card,'Add note');card=await f.companion.handleNote({user:f.user,chatId:'123',text:'Synthetic note'});
 assert.match(card.text,/2\/3/);assert.equal((await activeFacts(f))[0].note,'Synthetic note');
 card=await f.tap(card,'Edit');card=await f.tap(card,'Not sure');assert.match(card.text,/2\/3/);assert.equal((await activeFacts(f)).length,0);
 card=await f.tap(card,'No');card=await f.tap(card,'Skip');assert.match(card.text,/All 3 questions done/);
});
