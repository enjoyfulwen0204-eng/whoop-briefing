import test from 'node:test';
import assert from 'node:assert/strict';
import {journalFixture as fixture} from './retainedProactiveJournalFixture.js';
import {createRouter} from '../src/bot/router.js';
import {composeAnswer} from '../src/bot/answer.js';
import {shouldFollowUp} from '../src/bot/conversation.js';
import {createHealthQuery} from '../src/healthQuery.js';
import {journalCard} from '../src/stage7Cards.js';
import {addDays} from '../src/time.js';
import {selectDailyQuestions} from '../src/questionEngine.js';
import {TOPICS} from '../src/stage7Registry.js';
import {proactiveQuota} from '../src/proactiveQuota.js';
import {DAILY_ANOMALY_CANDIDATE} from '../src/stage7ProactiveJournal.js';
for(const locale of ['zh-TW','en','vi'])test(`retained v33 localized keyboard still accepts an answer; note/navigation create no fact (${locale})`,async t=>{
 const f=await fixture(t,{locale}),old=await f.oldSingle();
 assert.equal((await f.dispatch(old.deliveryId)).status,'DELIVERED');assert.equal(f.provider.calls.length,0);
 let card=old.card;assert.match(card.text,/2026-09-17/);
 const buttons=card.replyMarkup.inline_keyboard.flat();
 for(const label of [f.c.yes,f.c.no,f.c.unsure,f.c.skip,f.c.note])assert.ok(buttons.some(b=>b.text.endsWith(label)));
 assert.ok(buttons.every(b=>/\p{Extended_Pictographic}/u.test(b.text)&&/^j7:[A-Za-z0-9_-]{32}$/.test(b.callback_data)));
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM pending_questions')).rows[0].n,0);
 assert.equal((await f.companion.preferences(f.actor)).daily_enabled,0);
 card=await f.tap(card,f.c.note);card=await f.tap(card,f.c.back);
 assert.equal((await f.db.raw.execute('SELECT state,selected_choice FROM quick_action_interactions')).rows[0].selected_choice,null);
 assert.ok(card.text.includes(f.c.questions[1]));
 card=await f.companion.handleNote({user:f.user,chatId:'123',text:'Synthetic optional detail'});
 assert.ok(card.text.includes(f.c.questions[1]));
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
 card=await f.tap(card,f.c.yes);
 const fact=(await f.db.raw.execute("SELECT * FROM journal_events WHERE fact_status='ACTIVE'")).rows[0];
 assert.equal(fact.health_date,'2026-09-17');assert.equal(fact.provenance_mode,'TRUSTED_REGISTRY');assert.equal(fact.exposure_state,'EXPOSED');
 card=await f.tap(card,f.c.edit);card=await f.tap(card,f.c.no);
 assert.equal((await f.db.raw.execute("SELECT exposure_state FROM journal_events WHERE fact_status='ACTIVE'")).rows[0].exposure_state,'CONFIRMED_UNEXPOSED');
 card=await f.tap(card,f.c.edit);await f.tap(card,f.c.undo);assert.equal((await f.db.raw.execute("SELECT count(*) n FROM journal_events WHERE fact_status='ACTIVE'")).rows[0].n,0);
});
test('unpunctuated unrelated questions keep normal routing and direct answers preserve the old target',async t=>{
 const f=await fixture(t);await f.oldSingle();
 for(const text of ['為什麼今天這麼累','why am I tired today','tại sao hôm nay tôi mệt'])assert.equal(await f.companion.handleNote({user:f.user,chatId:'123',text}),null);
 const reply=await f.companion.handleNote({user:f.user,chatId:'123',text:'Synthetic direct context'});
 assert.match(reply.text,/2026-09-17/);assert.ok(reply.text.includes(f.c.questions[1]));
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
});
test('an own keyboard rejects cross-user and stale clicks; unsure and skip never become negative facts',async t=>{
 const f=await fixture(t),{card}=await f.oldSingle();
 const foreign=await f.companion.handle({user:await f.db.getUser('b'),chatId:'456',callback:{id:'foreign',from:{id:456},data:card.replyMarkup.inline_keyboard[0][0].callback_data,message:{message_id:701,chat:{id:456,type:'private'}}}});
 assert.equal(foreign.text,f.c.expired);let reply=await f.tap(card,f.c.unsure);
 const before=(await f.db.raw.execute('SELECT state,revision FROM quick_action_interactions')).rows[0];
 await f.tap(card,f.c.no);assert.deepEqual((await f.db.raw.execute('SELECT state,revision FROM quick_action_interactions')).rows[0],before);
 reply=await f.tap(reply,f.c.edit);await f.tap(reply,f.c.skip);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
});
test('real Proactive detection records one dated candidate and promotes it into the single daily card',async t=>{
 const f=await fixture(t),{checkAndAct}=await import('../src/proactiveAgent.js');
 // Independent synthetic physiology: thirty-five baseline days, then two
 // persistently low HRV days. No accepted insight or episode is fabricated.
 const origin=Date.parse('2026-08-14T00:00:00Z');
 async function day(n){
  const end=new Date(origin+n*86400000).toISOString(),start=new Date(origin+n*86400000-8*3600000).toISOString(),id=`synthetic-proactive-${n}`;
  await f.db.upsertSleeps('a',[{id,start,end,nap:false,score_state:'SCORED',timezone_offset:'+08:00',score:{sleep_performance_percentage:85,respiratory_rate:15,stage_summary:{total_light_sleep_time_milli:14000000,total_slow_wave_sleep_time_milli:7000000,total_rem_sleep_time_milli:6000000,total_awake_time_milli:1000000,total_no_data_time_milli:0,total_in_bed_time_milli:28000000},sleep_needed:{baseline_milli:28000000,need_from_sleep_debt_milli:0,need_from_recent_strain_milli:0,need_from_recent_nap_milli:0}}}],{timezone:'Asia/Taipei'});
  await f.db.upsertRecoveries('a',[{sleep_id:id,score_state:'SCORED',score:{recovery_score:60+n%3-1,hrv_rmssd_milli:n<35?50+n%4-2:n===35?15:14,resting_heart_rate:55+n%3-1,user_calibrating:false}}]);
 }
 for(let n=0;n<=35;n++)await day(n);
 await f.db.saveCapabilities('a',['hrv','rhr','recovery_score'].map(key=>({key,status:'SUPPORTED',reason:'synthetic'})),{expectedLifecycleGeneration:1,now:f.core.now()});
 const telegram={send(){throw Error('LOCAL_TEST_PROVIDER_MUST_NOT_SEND_SINGLE');}};
 const request={db:f.db,userId:'a',timezone:'Asia/Taipei',locale:'en',chatId:'123',expectedLifecycleGeneration:1,telegram};
 const first=await checkAndAct({...request,now:new Date('2026-09-18T04:00:00Z')});assert.equal(first.messageSent,false);
 await day(36);const result=await checkAndAct({...request,now:f.core.now()});
 assert.equal(result.decision,'LOG_ONLY');assert.equal(result.reason,DAILY_ANOMALY_CANDIDATE);assert.equal(result.messageSent,false);
 await checkAndAct({...request,now:f.core.now()});
 const rows=(await f.db.raw.execute({sql:"SELECT * FROM proactive_events WHERE json_extract(reason_json,'$.reason')=?",args:[DAILY_ANOMALY_CANDIDATE]})).rows;
 assert.equal(rows.length,1);assert.equal(rows[0].sent_at,null);assert.equal(rows[0].message_text,null);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM quick_action_interactions')).rows[0].n,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM pending_questions')).rows[0].n,0);
 assert.deepEqual(await proactiveQuota(f.db.raw,{userId:'a',timezone:'Asia/Taipei',now:f.core.now()}),{total:0,health:0,ask:0});
 // The same deviation formerly attached a topic-selection keyboard to this ordinary answer.
 const text='我今天狀態怎樣',resultForUser=await createHealthQuery({db:f.db,userId:'a',timezone:'Asia/Taipei',now:f.core.now()}).todayStatus();
 assert.equal(shouldFollowUp({result:resultForUser,journalCountForDay:0}),true);
 let followUps=0;
 const router=createRouter({db:f.db,journalFollowUp:()=>{followUps++;return {text:'legacy candidate menu'};}});
 const answer=await router.handleQuestion({text,chatId:'123',t:f.core.now(),userId:'a',timezone:'Asia/Taipei',locale:'zh-TW'});
 assert.equal(answer,await composeAnswer({question:text,result:resultForUser,locale:'zh-TW'}));assert.equal(followUps,0);
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM quick_action_interactions')).rows[0].n,0);
 await f.enableDaily();
 const p=await f.prepare(),same=await f.prepare();assert.equal(p.deliveryId,same.deliveryId);
 assert.equal(p.selections.length,3);assert.equal(p.selection.reason,'ANOMALY');
 const legacyTarget=addDays(resultForUser.health_date,-1);
 const menu=journalCard({kind:'QUICK',state:'ISSUED',category:null,target_date:legacyTarget},{locale:'en'});
 const legacyTopics=menu.buttons.flat().map(b=>b.action).filter(action=>action.startsWith('category:')).map(action=>action.slice(9));
 assert.equal(legacyTopics.length,19);assert.equal(p.selection.targetDate,legacyTarget);
 assert.deepEqual(p.selection.candidates.map(candidate=>candidate.category).sort(),[...legacyTopics].sort());
 const reason=JSON.parse(rows[0].reason_json);assert.equal(p.selection.category,reason.question_category);assert.equal(p.selection.targetDate,reason.question_target_date);
 assert.equal((await f.dispatch(p.deliveryId)).status,'DELIVERED');
 await f.dispatch(same.deliveryId);assert.equal(f.provider.calls.length,1);
 assert.deepEqual(await proactiveQuota(f.db.raw,{userId:'a',timezone:'Asia/Taipei',now:f.core.now()}),{total:1,health:0,ask:0});
 assert.equal((await f.db.raw.execute("SELECT count(*) n FROM phase4_source_links WHERE source_type='proactive_events' AND artifact_type='quick_action_interactions'")).rows[0].n,2);
});
for(const gate of ['disabled','excluded','wrong-day','wrong-target','unsupported','redacted'])test('fenced anomaly retains ordinary E3 order: '+gate,async t=>{
 const f=await fixture(t);
 await f.claimCandidate(gate==='unsupported'?'stress':'alcohol');
 if(gate==='disabled')await f.db.setProactiveEnabled('a',false,{now:f.core.now()});
 if(gate==='wrong-day')await f.db.raw.execute("UPDATE proactive_events SET health_date='2026-09-18'");
 if(gate==='wrong-target')await f.db.raw.execute("UPDATE proactive_events SET reason_json=json_set(reason_json,'$.question_target_date','2026-09-17')");
 if(gate==='redacted')await f.db.raw.execute("UPDATE proactive_events SET content_state='REDACTED',source_linkage_state='COMPLETE',health_content_redacted_at='2026-09-19T03:00:00Z',health_date='[REDACTED]',signals_json='{}',reason_json='{}',message_text=NULL");
 await f.enableDaily(gate==='excluded'?{excluded_topics_json:'["alcohol"]'}:{});
 const p=await f.prepare();assert.equal(p.selections.length,3);assert.ok(p.selections.every(s=>s.reason!=='ANOMALY'));
 if(gate==='excluded')assert.ok(!p.selections.some(s=>s.category==='alcohol'));
});
test('only three eligible topics may form a card; no smaller card falls back to a solo send',async t=>{
 const f=await fixture(t);await f.claimCandidate('alcohol');
 await f.enableDaily({excluded_topics_json:JSON.stringify(TOPICS.filter(c=>!['alcohol','travel'].includes(c)))});
 assert.equal((await f.prepare()).status,'NO_APPROPRIATE_QUESTION');
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_prompt_deliveries')).rows[0].n,0);
});
test('quiet hours and exhausted optional quota block even the highest priority anomaly',async t=>{
 const quiet=await fixture(t,{hour:'15'});await quiet.claimCandidate('alcohol');await quiet.enableDaily();assert.equal((await quiet.prepare()).status,'QUIET_HOURS');
 const f=await fixture(t);await f.claimCandidate('alcohol');await f.enableDaily();
 for(const policyVersion of ['synthetic-health','on-demand-association-v1'])await f.db.claimProactiveEvent('a',{healthDate:f.healthDay,idempotencyKey:policyVersion,signals:[],decision:'NOTIFY',policyVersion},{now:f.core.now(),expectedLifecycleGeneration:1});
 assert.equal((await f.prepare()).status,'OPTIONAL_DAILY_LIMIT');assert.equal(f.provider.calls.length,0);
});
test('changing proactive consent between selection and send fences the anomaly card',async t=>{
 const f=await fixture(t);await f.claimCandidate('alcohol');await f.enableDaily();
 const p=await f.prepare();assert.equal(p.selection.reason,'ANOMALY');
 await f.db.setProactiveEnabled('a',false,{now:f.core.now()});
 assert.equal((await f.dispatch(p.deliveryId)).status,'SUPPRESSED');assert.equal(f.provider.calls.length,0);
});
test('dated anomaly respects known facts, a prior explicit skip, and category cooldown before ranking',()=>{
 const base={topics:TOPICS,healthDay:'2026-09-19',targetDate:'2026-09-18',anomalyCategory:'alcohol'};
 const ordinary=selectDailyQuestions({...base,anomalyCategory:null});
 const promoted=selectDailyQuestions(base);assert.equal(promoted[0].category,'alcohol');
 assert.deepEqual(promoted.slice(1).map(s=>s.category),ordinary[0].candidates.filter(s=>s.category!=='alcohol').slice(0,2).map(s=>s.category));
 for(const gate of [
  {knownFacts:[{category:'alcohol',health_date:base.targetDate,fact_status:'ACTIVE',content_state:'PRESENT',exposure_state:'EXPOSED'}]},
  {history:[{category:'alcohol',target_date:base.targetDate,state:'SKIPPED',selected_choice:'SKIPPED'}]},
  {history:[{category:'alcohol',target_date:'2026-09-17',state:'ISSUED'}]},
 ]){
  const result=selectDailyQuestions({...base,...gate});assert.equal(result.length,3);
  assert.ok(result.every(s=>s.category!=='alcohol'&&s.reason!=='ANOMALY'));
 }
});
test('unrecognized answer to a pre-upgrade proactive question closes it without issuing a second question',async t=>{
 const f=await fixture(t),now=f.core.now();
 const claim=await f.db.claimProactiveEvent('a',{healthDate:f.healthDay,idempotencyKey:'legacy-proactive',signals:[],decision:'ASK_CONTEXT',policyVersion:'historical'},{now,expectedLifecycleGeneration:1});
 const id=await f.db.openPendingQuestion('a',{chatId:'123',question:'old question',intent:'proactive_signal',contextJson:{proactive_event_id:claim.id,lifecycle_generation:1,question_target_date:f.targetDate},ttlMs:3600000},{now});
 await f.db.markProactiveEventSent('a',claim.id,{pendingQuestionId:id},{now});
 const router=createRouter({db:f.db,now:()=>now});
 const reply=await router.route({text:'嗯嗯',chatId:'123',t:now,userId:'a',timezone:'Asia/Taipei',locale:'zh-TW'});
 assert.equal(typeof reply,'string');assert.doesNotMatch(reply,/[?？]/);
 const rows=(await f.db.raw.execute('SELECT status FROM pending_questions')).rows;
 assert.equal(rows.length,1);assert.equal(rows[0].status,'ANSWERED');
 assert.equal((await f.db.raw.execute('SELECT outcome FROM proactive_events')).rows[0].outcome,'NO_EXPLANATION_OFFERED');
 assert.equal((await f.db.raw.execute('SELECT count(*) n FROM journal_events')).rows[0].n,0);
});
