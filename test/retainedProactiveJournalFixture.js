import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createOwnedFileDb} from '../src/db.js';
import {fixtureKeys} from './localDb.js';
import {buildPhase4Core} from '../src/phase4Core.js';
import {composePhase4Stores} from '../src/phase4Repositories.js';
import {createSchemaTransitionRuntimeProfile,SCHEMA_TRANSITION_PROFILE} from '../src/schemaTransitionProfile.js';
async function syntheticPhase4Fixture(t,{targetVersion,now}){
 const directory=await mkdtemp(join(tmpdir(),'stage7-proactive-synthetic-'));
 const runtimeProfile=createSchemaTransitionRuntimeProfile({keys:fixtureKeys,environment:{PHASE4_EXECUTION_PROFILE:SCHEMA_TRANSITION_PROFILE}});
 const db=createOwnedFileDb({url:'file:'+join(directory,'fixture.db'),phase4Keys:fixtureKeys,runtimeProfile});
 t.after(async()=>{global.gc?.();await new Promise(r=>setImmediate(r));db.close();await rm(directory,{recursive:true,force:true});});
 await db.migrate({targetVersion});const admission=await db.admitRuntime();
 const core=await buildPhase4Core({processing:{client:db.raw,transaction:db.transaction,active:db.processingTransactionActive,afterCommit:db.afterProcessingCommit,afterCompletion:db.afterProcessingCompletion},keys:fixtureKeys,admission,now,authorizeMode(mode){assert.equal(mode,'SHADOW');}});
 for(const id of ['a','b']){await db.createUser({id,displayName:'Synthetic',timezone:'Asia/Taipei',status:'ACTIVE'},{now:now()});await core.initializeTenant(id,'SHADOW');}
 return {db,core,keys:fixtureKeys,stores:composePhase4Stores(core)};
}
import {createStage7Composition} from '../src/stage7Composition.js';
import {createStage7Dispatcher,createSyntheticJournalTelegram} from '../src/stage7Dispatcher.js';
import {JOURNAL_COPY} from '../src/stage7Registry.js';
import {confirmedLegacyBrief} from './confirmedLegacyBriefFixture.js';
import {DAILY_ANOMALY_CANDIDATE} from '../src/stage7ProactiveJournal.js';
import {localDate} from '../src/time.js';

export async function journalFixture(t,{locale='en',hour='04'}={}){
 const f=await syntheticPhase4Fixture(t,{targetVersion:33,now:()=>new Date(`2026-09-19T${hour}:00:00Z`)});
 await f.db.linkTelegram({userId:'a',chatId:'123',now:f.core.now()});
 await f.db.linkTelegram({userId:'b',chatId:'456',now:f.core.now()});
 await f.db.saveTokens('a',{accessToken:'synthetic',refreshToken:'synthetic',expiresAt:new Date('2026-12-01'),scope:'offline',whoopUserId:'synthetic'},{now:f.core.now()});
 await f.db.setLocale('a',locale);await f.db.ensureOnboarding('a',{state:'READY',now:f.core.now()});
 const user=await f.db.getUser('a'),companion=await createStage7Composition(f),actor=await companion.interactions.authenticate({user,chatId:'123'});
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,companion,provider});
 const healthDay=localDate(f.core.now(),'Asia/Taipei'),targetDate='2026-09-18';
 const prepare=()=>companion.prepareAfterBrief({user,chatId:'123',healthDay});
 async function enableDaily(patch={}){
  const prefs=await companion.preferences(actor);
  await companion.changePreferences(actor,prefs,{daily_enabled:1,...patch});
  await f.db.raw.execute({sql:"INSERT INTO report_claims(user_id,report_type,local_date,owner,claimed_at,expires_at,lifecycle_generation,delivery_state,telegram_message_id) VALUES('a','daily',?,'synthetic',?,?,?,'DELIVERED',11)",args:[healthDay,f.core.timestamp(),f.core.timestamp(),user.lifecycleGeneration]});
  await confirmedLegacyBrief({...f,user,companion},{day:healthDay});
 }
 const claimCandidate=(category,overrides={})=>f.db.claimProactiveEvent('a',{healthDate:healthDay,idempotencyKey:'synthetic-candidate',signals:[],decision:'LOG_ONLY',policyVersion:'synthetic',
  reason:{reason:DAILY_ANOMALY_CANDIDATE,question_category:category,question_target_date:targetDate},...overrides},{now:f.core.now(),expectedLifecycleGeneration:user.lifecycleGeneration});
 // Represent an older client and its persisted transport receipt without starting current transport.
 async function oldSingle(state='DELIVERED'){
  const key='synthetic-legacy-key',at=f.core.timestamp(),accepted=state==='DELIVERED';
  const issued=await companion.interactions.issue(actor,{kind:'DAILY',semanticKey:key,dayKey:f.keys.lookup(['journal-day-v1','a',healthDay]),category:'alcohol',targetDate:'2026-09-17',reason:'legacy-proactive-journal-v1'});
  const delivery={user_id:'a',delivery_id:'old-delivery',interaction_id:issued.row.interaction_id,semantic_key:key,kind:'DAILY',execution_mode:'SHADOW',state,
   schedule_json:JSON.stringify({source:'legacy-proactive-journal-v1',eventId:1}),lifecycle_generation:actor.state.lifecycle_generation,auth_generation:actor.state.auth_generation,
   chat_id:'123',preference_revision:(await companion.preferences(actor)).revision,created_at:at,updated_at:at,expires_at:issued.row.expires_at,attempt_count:state==='PROPOSED'?0:1,message_id:accepted?'701':null,...companion.interactions.privacyFields(actor.state)};
  await companion.interactions.insert('journal_prompt_deliveries',delivery);await companion.interactions.link('journal_prompt_deliveries',delivery);
  if(state!=='PROPOSED')await companion.interactions.insert('journal_delivery_attempts',{user_id:'a',delivery_id:delivery.delivery_id,attempt_id:'old-attempt',attempt_number:1,state,started_at:at,settled_at:state==='DELIVERY_STARTED'?null:at,message_id:delivery.message_id});
  if(accepted)await companion.interactions.bind(actor,issued.row.interaction_id,'701');
  const row=await companion.interactions.read('a',issued.row.interaction_id);
  return {deliveryId:delivery.delivery_id,card:await companion.card(actor,row)};
 }
 const dispatch=deliveryId=>dispatcher.dispatch({user,chatId:'123',deliveryId});
 let sequence=0;
 async function tap(reply,label,{chat='123',messageId=reply.editMessageId??701}={}){
  const button=reply.replyMarkup.inline_keyboard.flat().find(b=>b.text.slice(b.text.indexOf(' ')+1)===label);assert.ok(button,label);
  return companion.handle({user,chatId:chat,callback:{id:String(++sequence),data:button.callback_data,from:{id:Number(chat)},message:{message_id:Number(messageId),chat:{id:Number(chat),type:'private'}}}});
 }
 return {...f,user,actor,companion,provider,dispatcher,enableDaily,prepare,dispatch,tap,claimCandidate,oldSingle,healthDay,targetDate,c:JOURNAL_COPY[locale]};
}
