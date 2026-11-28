import assert from 'node:assert/strict';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';
import {createFamilySharing} from '../src/familySharing.js';

export const monday='2026-11-02T03:00:00Z';
export async function fixture(t,{at=monday,third=false}={}){
 let instant=new Date(at);const now=()=>new Date(instant),f=await syntheticStage7V33Fixture(t,{now});
 const ids=third?['a','b','c']:['a','b'];
 if(third){await f.db.createUser({id:'c',displayName:'Synthetic C',timezone:'Asia/Taipei',status:'ACTIVE'},{now:now()});await f.core.initializeTenant('c','SHADOW');}
 for(const [i,id] of ids.entries()){
  await f.db.saveTokens(id,{accessToken:'SYNTHETIC',refreshToken:'SYNTHETIC',expiresAt:new Date('2027-01-01'),scope:'offline',whoopUserId:'synthetic-'+id},{now:now()});
  await f.db.linkTelegram({userId:id,chatId:String(101+i),now:now()});
  await f.db.setLocale(id,'zh-TW');await f.db.ensureOnboarding(id,{state:'READY',now:now()});
  await f.db.raw.execute({sql:'INSERT INTO user_notification_preferences(user_id,created_at,updated_at) VALUES (?,?,?) ON CONFLICT DO NOTHING',args:[id,now().toISOString(),now().toISOString()]});
 }
 const environment={FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:ids.join(','),BODY_ENERGY_ON_DEMAND:'on'};
 const sent=[],calculations=[];let nextMessage=1;
 const send=async x=>{sent.push(structuredClone(x));return {message_id:nextMessage++};};
 const app=createFamilySharing({db:f.db,keys:f.keys,environment,now,send,bodyEnergyFactory:async()=>({inspect:async({userId})=>{calculations.push(userId);return {calculation:{quality_state:'LIMITED',value:82}};}})});
 const rows=()=>app.store.members();
 async function change(source,recipient,category='daily',value=true,kind='grant'){
  const r=await rows();return app.store.transaction('synthetic-control',[source,recipient,category,value,kind],()=>app.store.change({actor:r.find(x=>x.id===source),peer:r.find(x=>x.id===recipient),category,value,kind}));
 }
 const input=async id=>({user:await f.db.getUser(id),chatId:String(101+ids.indexOf(id))});
 async function open(id){const i=await input(id),reply=await app.ui.decorate({...i,text:'/settings',reply:{text:'⚙️ Settings'}});await app.ui.bind({...i,userId:id,reply},90);return reply;}
 async function click(id,reply,action,{messageId=90}={}){
  const cb=reply.replyMarkup.inline_keyboard.flat().find(b=>b.callback_data.endsWith('.'+action));assert.ok(cb,action);
  const i=await input(id),out=await app.ui.handle({...i,callback:{data:cb.callback_data,message:{message_id:messageId}}});
  if(out.familyGuard)await app.ui.bind({...i,userId:id,reply:out},90);return out;
 }
 function health(){let reads=0;
  t.mock.method(f.db,'getSleeps',async id=>{reads++;return [{id:'s-'+id,health_date:'2026-11-02',score_state:'SCORED',nap:0,total_sleep_milli:7.2*3600000,private_note:'PRIVATE_NEVER_SHARE'},
   {id:'prev-'+id,health_date:'2026-10-31',score_state:'SCORED',nap:0,total_sleep_milli:8*3600000},
   {id:'older-'+id,health_date:'2026-10-24',score_state:'SCORED',nap:0,total_sleep_milli:7*3600000}];});
  t.mock.method(f.db,'getRecoveries',async id=>{reads++;return [{sleep_id:'s-'+id,score_state:'SCORED',recovery_score:78},{sleep_id:'prev-'+id,score_state:'SCORED',recovery_score:72},{sleep_id:'older-'+id,score_state:'SCORED',recovery_score:62}];});
  return ()=>reads;
 }
 return {...f,app,environment,sent,calculations,change,open,click,input,rows,health,now,setTime:x=>{instant=new Date(x);}};
}

