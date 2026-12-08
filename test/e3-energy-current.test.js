import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {renderTimedEnergy,extrasReports} from '../src/timedEnergy.js';
import {renderOnDemandBody} from '../src/onDemandBodyEnergy.js';
import {privateKeyboard,privateShortcut} from '../src/bot/privateControls.js';
import {createUpdateProcessor} from '../src/bot/updateProcessor.js';
import {runDaily} from '../src/daily.js';
import {LIFECYCLE_UNFENCED} from '../src/accountLifecycle.js';
import {makeDataset} from './fixtures.js';
import {fakeDb,fakeTelegram,fakeCoach} from './fakes.js';
import {followFixture} from './morningFollowupsFixture.js';

const locales=['zh-TW','en','vi'];
const calculation=value=>({quality_state:'AVAILABLE',value,reasons:[],drivers:{initial_charge:70,time_depletion:70-value,load_depletion:0,nap_recharge:0}});
const energyLabels={'zh-TW':'🔋 電量',en:'🔋 Energy',vi:'🔋 Năng lượng'};
for(const locale of locales){
 test(`${locale}: current energy boundary is inclusive at 33 on all scheduled slots and on-demand details`,()=>{
  for(const [value,icon] of [[0,'🪫'],[33,'🪫'],[34,'🔋'],[100,'🔋']]){
   for(const hour of [15,18,21])assert.ok(renderTimedEnergy(locale,hour,value,70,50).startsWith(icon+' '));
   for(const quality_state of ['AVAILABLE','LIMITED'])for(const details of [false,true]){
    assert.ok(renderOnDemandBody({...calculation(value),quality_state},{locale,details}).startsWith(icon+' '));
   }
  }
  assert.ok(renderTimedEnergy(locale,21,33,70,null).split('\n').at(-1).startsWith('🌙 '));
  assert.ok(!renderTimedEnergy(locale,21,34,70,null).includes('🌙 '));
  assert.ok(renderOnDemandBody({quality_state:'NO_DATA'},{locale}).startsWith('🔋 Body Energy'));
 });
 test(`${locale}: unchanged fixed keyboard routes through /energy and receives the current battery icon`,async()=>{
  assert.equal(privateKeyboard(locale).keyboard[0][0].text,energyLabels[locale]);
  assert.equal(privateShortcut(energyLabels[locale]),'/energy');
  const user={id:'synthetic',status:'ACTIVE',timezone:'Asia/Taipei',lifecycleGeneration:1},sent=[],routes=[];
  let value=33;
  const processor=createUpdateProcessor({
   db:{claimTelegramUpdate:async()=>({ok:true,state:'claimed'}),completeTelegramUpdate:async()=>true,markTelegramUpdateProcessing:async()=>true,getLocale:async()=>locale},
   resolveUser:async()=>({user}),
   handleMessage:async({text})=>{routes.push(text);return renderOnDemandBody(calculation(value),{locale,details:true});},
   sendReply:async({reply})=>{sent.push(reply);return {sent:true,messageId:15};},
  });
  let id=300;
  for(const next of [33,34]){
   value=next;
   for(const text of ['/energy',energyLabels[locale]])await processor.processUpdate({update_id:id++,message:{message_id:id,chat:{id:123,type:'private'},from:{id:123,is_bot:false},date:1,text}});
  }
  assert.deepEqual(routes,Array(4).fill('/energy'));
  assert.deepEqual(sent.map(s=>s.split(' ')[0]),['🪫','🪫','🔋','🔋']);
 });
 test(`${locale}: accepted scheduled delivery uses the same 33/34 boundary`,async()=>{
  for(const value of [33,34]){
   const f=followFixture({at:'2026-11-03T07:10:00Z',gap:0});
   const input={...f.input,locale,tick:f.input.now(),syncReady:async()=>true,enrollment:{eligible:async()=>true,read:async()=>({timedEnergy:true})},
    getBody:async()=>({identityCurrent:async()=>true,inspect:async({healthDate})=>({calculation:calculation(value),identity:[1],wakeAt:'fixture',healthDate})})};
   const result=await extrasReports(input,{step:(_name,fn)=>fn(),predict:async()=>({status:'MODEL_UNQUALIFIED'})});
   assert.equal(result.timed_energy,'DELIVERED');assert.equal(f.sent.length,1);
   assert.ok(f.sent[0].startsWith(value===33?'🪫 ':'🔋 '));
  }
 });
}

// Captured before E3 from production main 016c0aae2bc0ad045598bf03f6a27d1c5bdc50b1.
// Digests cover every UTF-8 byte of full synthetic runDaily messages, including
// the wake-charge section, at both sides of the new current-charge boundary.
const morningDigests={
 'zh-TW':['4a9530dc65664d9605f9b624f63aa61d6859c7c79fbde9102e0a6a60742dbfd1','856414fece1a0146ff2f5f11a463c7f271673f40a8d2abf3e0d62def671e3906'],
 en:['d0d8e76bd1048e33d09eeac4f7123b2b4776202b7078e1d34fd1b65cf51bd11c','7ae9032ce86a91ca45e250fd43e2509177601d977d33ad4880413d4ff9f21e3e'],
 vi:['c24959e4f7e54d8a46a7dfdd4fb46f7c9181ef7ff6008e8c1529ca7598397f93','5d9532c81e05b5ea32c8d35afeec89abff922a414d9a35fdc7b0c58014a9da65'],
};
for(const locale of locales)test(`${locale}: complete morning message snapshots remain byte-for-byte identical to pre-E3 main`,async()=>{
 const now=new Date('2026-11-05T02:00:00Z'),timezone='Asia/Taipei';
 for(const [index,value] of [33,34].entries()){
  const fresh=makeDataset({now,withNaps:false,overrides:{0:{hrv:90,strain:4,recovery_score:46}}}),db=fakeDb(),telegram=fakeTelegram(),coach=fakeCoach();
  const bodyEnergy={currentSection:async({morning})=>{
   assert.equal(morning,true);
   return {status:'AVAILABLE',message:renderOnDemandBody({...calculation(value),drivers:{...calculation(value).drivers,initial_charge:value}},{locale,morning}),verifyCurrent:async()=>true};
  }};
  const result=await runDaily({db,telegram,bodyEnergy,userId:'a',timezone,locale,now,coach,expectedLifecycleGeneration:LIFECYCLE_UNFENCED,
   source:{poll:async()=>fresh,history:async()=>fresh},prepareMorningSources:async()=>({history:fresh,coach})});
  assert.equal(result.status,'sent');assert.equal(telegram.sent.length,1);
  assert.equal(createHash('sha256').update(telegram.sent[0]).digest('hex'),morningDigests[locale][index]);
 }
});
