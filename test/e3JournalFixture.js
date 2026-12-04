import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';
import {confirmedLegacyBrief} from './confirmedLegacyBriefFixture.js';
import {TOPICS} from '../src/stage7Registry.js';
import {createStage7Dispatcher,createSyntheticJournalTelegram} from '../src/stage7Dispatcher.js';

export async function batchFixture(t,{locale='en',topics=['alcohol','stress','sickness'],trackingTopics=[],now,dispatch=true,ready=false,targetVersion}={}){
 const f=await stage7Fixture(t,{now,targetVersion}),c=f.companion;
 if(ready)await f.db.ensureOnboarding('a',{state:'READY',now:f.core.now()});
 await f.db.setLocale('a',locale,{now:f.core.now()});
 const actor=await c.interactions.authenticate({user:f.user,chatId:'123'}),prefs=await c.preferences(actor);
 await c.changePreferences(actor,prefs,{daily_enabled:1,topics_json:JSON.stringify(trackingTopics),excluded_topics_json:JSON.stringify(TOPICS.filter(topic=>!topics.includes(topic)))});
 await f.db.raw.execute({sql:"INSERT INTO report_claims(user_id,report_type,local_date,owner,claimed_at,expires_at,lifecycle_generation,delivery_state,telegram_message_id) VALUES('a','daily','2026-09-19','synthetic',?,?,?,'DELIVERED',11)",args:[f.core.timestamp(),f.core.timestamp(),f.user.lifecycleGeneration]});
 await confirmedLegacyBrief({...f,companion:c,user:f.user});
 const prepared=await c.prepareAfterBrief({user:f.user,chatId:'123',healthDay:'2026-09-19'});
 assert.equal(prepared.status,'PROPOSED');
 const provider=createSyntheticJournalTelegram(),dispatcher=createStage7Dispatcher({...f,companion:c,provider});
 if(dispatch)assert.equal((await dispatcher.dispatch({user:f.user,chatId:'123',deliveryId:prepared.deliveryId})).status,'DELIVERED');
 const row=()=>c.interactions.read('a',prepared.interactionId);
 const root=await row();
 return {...f,actor,prepared,provider,dispatcher,root,readRoot:row,first:await c.card(actor,root)};
}
export const activeFacts=async f=>(await f.db.raw.execute("SELECT * FROM journal_events WHERE fact_status='ACTIVE' AND content_state='PRESENT'")).rows;
export const callbackFor=(card,label,id='new-callback')=>({id,data:card.replyMarkup.inline_keyboard.flat().find(b=>b.text.includes(label)).callback_data,from:{id:123},message:{message_id:Number(card.editMessageId),chat:{id:123,type:'private'}}});
