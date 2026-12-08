import test from 'node:test';import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';

test('YES saves immediately, optional detail revises one canonical fact; edit NO and undo preserve privacy invalidation',async t=>{
 const f=await stage7Fixture(t),{companion:c,db}=f;
 await db.setLocale('a','en',{now:f.core.now()});
 let card=await f.command();card=await f.tap(card,'Caffeine');const question=card;card=await f.tap(card,'Yes');
 const initial=(await db.raw.execute("SELECT * FROM journal_events WHERE fact_status='ACTIVE'")).rows;
 assert.equal(initial.length,1);assert.equal(initial[0].answer_polarity,'YES');assert.equal(initial[0].subtype,null);
 assert.ok(!card.replyMarkup.inline_keyboard.flat().some(b=>b.text.includes('Confirm')));
 await f.tap(question,'Yes');assert.equal((await db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,1);
 const detail=card;card=await f.tap(card,'Evening');
 let facts=(await db.raw.execute("SELECT * FROM journal_events WHERE fact_status='ACTIVE'")).rows;assert.equal(facts.length,1);
 const fact=facts[0];assert.equal(fact.provenance_mode,'TRUSTED_REGISTRY');assert.equal(fact.raw_answer_excerpt,null);assert.equal(fact.health_date,'2026-09-18');assert.equal(fact.answer_polarity,'YES');assert.equal(fact.subtype,'last_intake_evening');
 assert.equal(fact.logical_fact_id,initial[0].logical_fact_id);assert.equal(fact.revision,initial[0].revision+1);
 await f.tap(detail,'Evening');assert.equal((await db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,2);
 card=await f.tap(card,'Edit');card=await f.tap(card,'No');
 facts=(await db.raw.execute('SELECT * FROM journal_events ORDER BY revision')).rows;assert.equal(facts.length,3);
 for(const prior of facts.slice(0,2)){assert.equal(prior.content_state,'REDACTED');assert.equal(prior.registered_choice,null);}
 assert.equal(facts[2].answer_polarity,'NO');assert.equal(facts[2].logical_fact_id,fact.logical_fact_id);
 assert.equal((await db.raw.execute("SELECT pending_purge_count n FROM phase4_user_state WHERE user_id='a'")).rows[0].n,0);
 card=await f.tap(card,'Edit');card=await f.tap(card,'Retract');assert.match(card.text,/retracted/);
 assert.equal((await db.raw.execute("SELECT count(*) n FROM journal_events WHERE fact_status='SUPERSEDED' AND content_state='REDACTED' AND answer_polarity IS NULL AND note IS NULL")).rows[0].n,3);
 assert.equal((await db.raw.execute("SELECT count(*) n FROM journal_events WHERE fact_status='ACTIVE' OR content_state='PRESENT'")).rows[0].n,0);assert.equal((await db.raw.execute('SELECT count(*) n FROM journal_event_tombstones')).rows[0].n,1);
 const interactions=(await db.raw.execute({sql:"SELECT * FROM quick_action_interactions WHERE logical_fact_id=?",args:[fact.logical_fact_id]})).rows;
 for(const row of interactions){assert.equal(row.note,null);assert.equal(row.selected_choice,null);assert.equal((await db.raw.execute({sql:'SELECT count(*) n FROM journal_callback_tokens WHERE user_id=? AND interaction_id=?',args:['a',row.interaction_id]})).rows[0].n,0);}
 assert.equal((await db.raw.execute("SELECT count(*) n FROM journal_events WHERE user_id='b'")).rows[0].n,0);
});
