import test from 'node:test';
import assert from 'node:assert/strict';
import {createTelegramApi} from '../src/bot/api.js';
import {createUpdateProcessor} from '../src/bot/updateProcessor.js';
import {createStage7Runtime} from '../src/stage7Runtime.js';
import {createBetaEnrollment,DISCLAIMER_VERSION} from '../src/betaEnrollment.js';
import {operationalLogFields} from '../src/logger.js';
import {batchFixture,callbackFor,activeFacts} from './e3JournalFixture.js';

test('card deletion requires positive private IDs and a true Telegram acknowledgment',async()=>{
 const calls=[];
 let result=true;
 const api=createTelegramApi({botToken:'synthetic',fetchImpl:async(url,options)=>{
  calls.push({method:new URL(url).pathname.split('/').at(-1),body:JSON.parse(options.body)});
  return Response.json({ok:true,result});
 }});
 for(const [chat,message] of [['-123',42],[123,0],[123,'42.0'],[123,1.5],['@group',42]]){
  await assert.rejects(api.deleteMessage(chat,message),/DELETE_ID_INVALID/);
 }
 assert.equal(calls.length,0);
 assert.equal(await api.deleteMessage('123','42'),true);
 assert.deepEqual(calls,[{method:'deleteMessage',body:{chat_id:'123',message_id:42}}]);
 result={message_id:42};
 await assert.rejects(api.deleteMessage('123',42),/DELETE_ACK_INVALID/);
});

test('natural companion tick deletes only the expired private message, even in quiet hours',async t=>{
 let at=new Date('2026-09-19T00:00:00Z');
 const now=()=>at;
 const f=await batchFixture(t,{now,ready:true});
 const environment={STAGE7_COMPANION:'on',STAGE7_AUTOMATIC:'on',BETA_MAX_USERS:'7',REGISTRATION_MODE:'closed'};
 const beta=createBetaEnrollment({db:f.db,keys:f.keys,environment,now});
 await beta.write('member',f.user.id,{consent:{version:DISCLAIMER_VERSION,at:at.toISOString()}});
 assert.equal(await beta.eligible(f.user),true);
 const input={user:f.user,chatId:'123'};
 const calls=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  calls.push({method:new URL(url).pathname.split('/').at(-1),body:JSON.parse(options.body)});
  return Response.json({ok:true,result:true});
 });
 const app=await createStage7Runtime({db:f.db,keys:f.keys,environment,env:{telegramBotToken:'synthetic'},now});
 const counts=[];
 const write=process.stdout.write.bind(process.stdout);
 t.mock.method(process.stdout,'write',(line,...args)=>{
  if(typeof line==='string'&&line.includes('"event":"journal_daily_batch_cleanup"')){
   const event=JSON.parse(line);
   counts.push([event.closed,event.deleted,event.failed]);
  }
  return write(line,...args);
 });
 at=new Date('2026-09-19T15:00:00Z'); // Taipei 23:00
 await app.tick(input);
 await app.tick(input);
 assert.deepEqual(calls,[{method:'deleteMessage',body:{chat_id:'123',message_id:Number(f.first.editMessageId)}}]);
 assert.deepEqual(counts,[[1,1,0]]);
 assert.deepEqual(operationalLogFields({closed:1,deleted:1,failed:0,chat_id:'123'}),{closed:1,deleted:1,failed:0});
 const acknowledgments=[],unexpected=[];
 const processor=createUpdateProcessor({
  db:f.db,now,resolveUser:chat=>f.db.resolveUserByChatId(chat),
  stage7Inbound:app.stage7Inbound,stage7Reply:app.stage7Reply,
  handleMessage:async()=>{unexpected.push('chat');return 'unexpected reply';},
  sendReply:async()=>{unexpected.push('send');return {sent:true};},
  answerCallback:async id=>acknowledgments.push(id)
 });
 const callback=callbackFor(f.first,'Yes','old-button');
 await processor.processUpdate({update_id:12401,callback_query:callback});
 assert.deepEqual(acknowledgments,['old-button']);
 assert.deepEqual(unexpected,[]);
 assert.equal((await activeFacts(f)).length,0);
 assert.equal(calls.length,1);
});
