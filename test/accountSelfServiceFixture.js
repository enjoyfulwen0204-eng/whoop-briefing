import assert from 'node:assert/strict';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';
import {createAccountSelfService} from '../src/accountSelfService.js';
import {createUpdateProcessor} from '../src/bot/updateProcessor.js';
import {createFamilySharing} from '../src/familySharing.js';
import {createUserErasure} from '../src/userErasure.js';
// Family delivery assertions run inside the current 11:00–13:30 Taipei window.
export const now=()=>new Date('2026-11-01T03:00:00Z');
export async function setup(t,{remote=true,erase=false,ownerIds=['b']}={}){
 const f=await syntheticStage7V33Fixture(t,{now});
 for(const [id,chat] of [['a','101'],['b','102']]){await f.db.saveTokens(id,{accessToken:'SYNTHETIC_ACCESS',refreshToken:'SYNTHETIC_REFRESH',expiresAt:new Date('2027-01-01'),whoopUserId:'synthetic-'+id});await f.db.linkTelegram({userId:id,chatId:chat,now:now()});await f.db.setLocale(id,'zh-TW');await f.db.ensureOnboarding(id,{state:'READY',now:now()});}
 const family=createFamilySharing({db:f.db,keys:f.keys,environment:{FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:'a,b'},now,send:()=>{throw Error('NO_SEND');}});
 let calls=0;const revoke=async token=>{assert.equal(token,'SYNTHETIC_ACCESS');calls++;return remote;};
 const erasure=erase?createUserErasure({db:f.db,keys:f.keys,family,now,revoke,environment:{OWNER_USER_IDS:ownerIds.join(','),FAMILY_GROUP_USER_IDS:'a,b'}}):null;
 const control=createAccountSelfService({db:f.db,keys:f.keys,family,now,revoke,erasure,ownerIds});
 const user=await f.db.getUser('a'),input={user,chatId:'101'},sent=[];
 const processor=createUpdateProcessor({db:f.db,now,accountControl:control,resolveUser:id=>f.db.resolveUserByChatId(id),handleMessage:()=>{throw Error('NO_HEALTH');},sendReply:control.wrapSender(async x=>{sent.push(x);return {sent:true,messageId:80};}),answerCallback:async()=>{}});
 let n=1;
 async function click(reply,action){const button=reply.replyMarkup.inline_keyboard.flat().find(b=>b.callback_data.endsWith('.'+action));assert.ok(button,action);const update={update_id:n++,callback_query:{id:'callback'+n,data:button.callback_data,from:{id:101},message:{message_id:80,chat:{id:101,type:'private'}}}};const result=await processor.processUpdate(update);assert.equal(result.outcome,'processed');return sent.at(-1)?.reply;}
 return {...f,family,control,input,click,sent,processor,calls:()=>calls,open:async()=>{const reply=await f.db.transaction(()=>control.decorate({...input,text:'/settings',reply:{text:'settings'}}));await control.wrapSender(async()=>({sent:true,messageId:80}))({reply});return reply;}};
}
