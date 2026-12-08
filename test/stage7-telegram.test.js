import test from 'node:test';import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';
import {createStage7TelegramDevelopment} from '../src/stage7TelegramDevelopment.js';
import {HEALTH_REDACTED} from '../src/phase4PrivacySentinels.js';
import {conversationKeyOf} from '../src/bot/updateProcessor.js';

test('native synthetic Telegram pipeline ACKs early, edits the same card, persists receipts and rejects tenant switching',async t=>{
 const f=await stage7Fixture(t),app=await createStage7TelegramDevelopment(f);await f.db.setLocale('a','en',{now:f.core.now()});
 const journalRows=async userId=>(await f.db.raw.execute({sql:'SELECT * FROM journal_events WHERE user_id=? ORDER BY revision',args:[userId]})).rows;
 const sourceText='caffeine at 2026-09-18T03:00:00.000Z';
 const other=await f.stores.journal.create(await f.stores.captureControl('b'),{
  sourceEventKey:'unrelated-fact',sourceText,candidate:{category:'caffeine',eventAt:'2026-09-18T03:00:00.000Z',
   valueKind:'PRESENCE',exposureState:'EXPOSED',extractionConfidence:1,excerptStart:0,excerptEnd:sourceText.length},
 });
 assert.equal(other.status,'ACCEPT');
 const otherBefore=await journalRows('b');
 assert.equal(otherBefore.length,1);
 const message={update_id:5001,message:{message_id:1,text:'/journal',chat:{id:123,type:'private'},from:{id:123,is_bot:false}}};
 const initial=await app.processor.processUpdate(message);assert.equal(app.provider.calls.length,1,JSON.stringify(initial));
 let last=app.provider.calls.at(-1),sequence=5002;const messageId=(await f.db.getTelegramOperation(5001)).telegramMessageId??701;
 async function tap(label,chat=123){const button=last.replyMarkup.inline_keyboard.flat().find(b=>b.text.includes(label));assert.ok(button);
  const update={update_id:sequence++,callback_query:{id:'q'+sequence,data:button.callback_data,from:{id:chat,is_bot:false},message:{message_id:Number(last.editMessageId??messageId),chat:{id:chat,type:'private'}}}};
  assert.equal(conversationKeyOf(update,{stage7Enabled:true}),`tg:${chat}`);const before=app.provider.calls.length;await app.processor.processUpdate(update);if(app.provider.calls.length>before)last=app.provider.calls.at(-1);return update;
 }
 await tap('Alcohol');const accepted=await tap('Yes');
 const acceptedRows=await journalRows('a');
 assert.equal(acceptedRows.length,1);
 assert.equal(acceptedRows[0].answer_polarity,'YES');
 const factId=acceptedRows[0].logical_fact_id;
 assert.equal(app.provider.calls.filter(c=>!c.editMessageId).length,1);
 const count=app.provider.calls.length;await app.processor.processUpdate(accepted);assert.equal(app.provider.calls.length,count);
 const button=last.replyMarkup.inline_keyboard.flat().find(b=>b.text.includes('Edit'));
 await tap('Edit');await tap('No');
 const beforeRetract=await journalRows('a');
 assert.equal(beforeRetract.length,2);
 assert.deepEqual(beforeRetract.map(row=>row.answer_polarity),[null,'NO']);
 await tap('Edit');await tap('Retract');
 const history=await journalRows('a');
 assert.deepEqual(history.map(row=>[row.id,row.logical_fact_id,row.privacy_artifact_id,row.revision]),[
  [acceptedRows[0].id,factId,acceptedRows[0].privacy_artifact_id,1],
  [beforeRetract[1].id,factId,beforeRetract[1].privacy_artifact_id,2],
 ]);
 assert.ok(history.every(row=>row.privacy_artifact_id));
 assert.notEqual(history[0].privacy_artifact_id,history[1].privacy_artifact_id);
 assert.equal(history[1].supersedes_event_id,history[0].id);
 for(const row of history){
  assert.equal(row.fact_status,'SUPERSEDED');
  assert.equal(row.content_state,'REDACTED');
  assert.equal(row.source_linkage_state,'DISCONNECTED');
  assert.equal(row.health_content_redaction_reason,'SOURCE_CORRECTED');
  assert.ok(row.health_content_redacted_at);
  for(const name of ['category','source','event_at','health_date'])assert.equal(row[name],HEALTH_REDACTED,name);
  for(const name of ['content_digest_salt','registered_choice','answer_polarity','raw_answer_excerpt','note','exposure_state',
   'numeric_value','text_value','registry_id','interaction_id','callback_receipt','question_identity','target_health_date'])assert.equal(row[name],null,name);
 }
 const tombstones=(await f.db.raw.execute('SELECT user_id,logical_fact_id FROM journal_event_tombstones')).rows;
 assert.deepEqual(tombstones.map(row=>[row.user_id,row.logical_fact_id]),[['a',factId]]);
 await f.stores.withContext('a',{executionMode:'SHADOW'},async ctx=>{
  assert.equal(await f.stores.journal.read(ctx,factId),null);
  assert.deepEqual(await f.stores.journal.list(ctx),[]);
 });
 assert.equal((await f.db.raw.execute("SELECT pending_purge_count FROM phase4_user_state WHERE user_id='a'")).rows[0].pending_purge_count,0);
 await app.processor.processUpdate({update_id:6000,callback_query:{id:'foreign',data:button.callback_data,from:{id:456},message:{message_id:messageId,chat:{id:456,type:'private'}}}});
 assert.deepEqual(await journalRows('b'),otherBefore);
 await f.stores.withContext('b',{executionMode:'SHADOW'},async ctx=>{
  const readable=await f.stores.journal.read(ctx,other.logicalFactId);
  assert.equal(readable.row.privacy_artifact_id,otherBefore[0].privacy_artifact_id);
  assert.equal(readable.row.raw_answer_excerpt,sourceText);
 });
 assert.ok(app.acks.includes('foreign'));assert.equal(app.acks.length,8);
});
