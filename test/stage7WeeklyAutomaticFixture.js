import {stage7Fixture} from './stage7Fixture.js';
import {confirmedLegacyBrief} from './confirmedLegacyBriefFixture.js';
import {localDate} from '../src/time.js';

export async function fixture(t,{records=true,optIn=true,locale='en'}={}){
 let clock=new Date('2026-09-21T04:10:00.000Z');
 const f=await stage7Fixture(t,{now:()=>new Date(clock)});
 await f.db.setLocale('a','en',{now:f.core.now()});
 await f.db.ensureOnboarding('a',{state:'READY',now:f.core.now()});
 const actor=await f.companion.interactions.authenticate({user:f.user,chatId:'123'});
 let saved;
 if(records){let card=await f.command();card=await f.tap(card,'Alcohol');saved=await f.tap(card,'Yes');}
 await f.db.setLocale('a',locale,{now:f.core.now()});
 const current=await f.companion.interactions.authenticate({user:f.user,chatId:'123'});
 await f.core.transaction(async()=>{const prefs=await f.companion.preferences(current);await f.companion.changePreferences(current,prefs,{weekly_enabled:Number(optIn),topics_json:'["alcohol"]'});});
 const freshActor=()=>f.companion.interactions.authenticate({user:f.user,chatId:'123'});
 async function brief(){
  const day=localDate(f.core.now(),'Asia/Taipei');
  await f.db.raw.execute({sql:"INSERT INTO report_claims(user_id,report_type,local_date,owner,claimed_at,expires_at,lifecycle_generation,delivery_state,telegram_message_id) VALUES('a','daily',?,'synthetic',?,?,?,'DELIVERED',11)",args:[day,f.core.timestamp(),f.core.timestamp(),f.user.lifecycleGeneration]});
  await confirmedLegacyBrief(f,{day});
 }
 await brief();
 const read=async id=>(await f.db.raw.execute({sql:'SELECT * FROM journal_prompt_deliveries WHERE user_id=? AND delivery_id=?',args:['a',id]})).rows[0];
 const prepare=async()=>f.companion.weekly.prepare(await freshActor(),{automatic:true});
 return {...f,actor:current,saved,brief,read,prepare,freshActor,setTime:at=>{clock=new Date(at);},request:{user:f.user,chatId:'123'}};
}
