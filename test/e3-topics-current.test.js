import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {TOPICS,TOPIC_ICONS,JOURNAL_COPY,journalQuestion,journalTopicInText} from '../src/stage7Registry.js';
import {JOURNAL_TOPIC_ALIASES} from '../src/journalTopicCatalog.js';
import {CATEGORIES,CATEGORY_FACTOR_KEYS,parseLogCommand,labelForCategory} from '../src/journal.js';
import {t} from '../src/localization.js';
import {createRouter,parseNaturalJournal,looksLikeJournal} from '../src/bot/router.js';
import {AI_PURPOSE} from '../src/config.js';
import {INFORMATION_GAIN_POLICY} from '../src/proactivePolicy.js';
import {mentionsLoggableEvent} from '../src/bot/conversation.js';
import {validateJournalCandidate} from '../src/journalFoundationValidation.js';
import {calculateAssociations,associationQuestion,renderAssociations} from '../src/onDemandAssociations.js';
import {summarizeJournalWeek,renderJournalWeek} from '../src/stage7WeeklyReview.js';
import {updateAssociationMemory,latestMemory,renderMemory} from '../src/associationMemory.js';
import {createPublicBetaPresentation,authorizePublicBetaRuntime,publicBetaPolicy} from '../src/publicBeta.js';
import {assessUrgency} from '../src/bot/triage.js';
import {emergencyKeywordHit} from '../src/bot/emergencyKeywords.js';
import {journalCard} from '../src/stage7Cards.js';
import {stage7Fixture} from './stage7Fixture.js';
import {createHealthQuery} from '../src/healthQuery.js';
import {createStage5PresentationReader} from '../src/stage5PresentationReader.js';
import {bodyInput} from './bodyEnergyFixture.js';
import {addDays} from '../src/time.js';
const locales=['zh-TW','en','vi'],today='2026-09-19',at=new Date(today+'T06:00:00Z');
const newAliases={
 screen_before_bed:['睡前滑手機','phone before bed','dùng điện thoại trước khi ngủ'],nap:['午睡','nap','ngủ trưa'],
 meditation:['冥想','meditation','thiền'],hydration:['喝夠水','enough water','uống đủ nước'],
 late_sweets:['晚上吃甜食','late sweets','đồ ngọt buổi tối'],morning_sunlight:['早上曬太陽','morning sunlight','nắng buổi sáng'],
 sauna:['泡澡','hot bath','xông hơi'],cold_shower:['冷水澡','cold shower','tắm nước lạnh'],
 big_meal:['吃很飽','big meal','ăn rất no'],sickness:['不舒服','unwell','không khỏe'],
 late_work:['加班','overtime','làm thêm giờ'],social:['聚會','gathering','tụ họp'],
};
function sourceCandidate(category,text){return {category,eventAt:at.toISOString(),valueKind:'PRESENCE',exposureState:'EXPOSED',extractionConfidence:1,excerptStart:0,excerptEnd:[...text].length};}
function associationInput(){const days=[],facts=[];for(let n=0;n<12;n++){const date=addDays(today,-n);days.push({health_date:date,hrv:n<6?40:60});for(const category of TOPICS)facts.push({category,health_date:addDays(date,-1),exposure_state:n<6?'EXPOSED':'CONFIRMED_UNEXPOSED',fact_status:'ACTIVE',content_state:'PRESENT'});}return {days,facts,today};}

test('E3 registry has exactly 19 topics, all three locales and three distinct rotating phrasings each',()=>{
 assert.equal(TOPICS.length,19);assert.equal(new Set(TOPICS).size,19);
 for(const locale of locales){const c=JOURNAL_COPY[locale];assert.equal(c.topics.length,19);assert.equal(c.questionVariants.length,19);assert.match(c.daily,/3/);
  for(const [index,topic] of TOPICS.entries()){assert.ok(CATEGORIES.includes(topic));assert.ok(TOPIC_ICONS[topic]);assert.ok(c.topics[index]);
   const variants=c.questionVariants[index];assert.ok(variants.length>=2&&variants.length<=3);assert.equal(new Set(variants).size,variants.length);
   for(let n=0;n<2*variants.length;n++)assert.equal(journalQuestion(topic,locale,n),variants[n%variants.length]);
   assert.equal(c.questions[index],variants[0]);assert.ok(labelForCategory(topic,locale));assert.doesNotMatch(labelForCategory(topic,locale),/factor\.|categoryUnknown|undefined/);
   assert.ok(t(locale,'proactive.prompt.'+topic));assert.equal(INFORMATION_GAIN_POLICY.CANDIDATES[topic],true);assert.ok([-1,0].includes(INFORMATION_GAIN_POLICY.TARGET_DAY_OFFSET[topic]));
  }
 }
 assert.throws(()=>journalQuestion('unknown','en'),/UNREGISTERED/);
});

test('E3 new topics accept deterministic commands and natural-language evidence in all three languages',()=>{
 for(const [category,aliases] of Object.entries(newAliases))for(const alias of aliases){
  assert.equal(journalTopicInText(alias),category,alias);assert.equal(mentionsLoggableEvent(alias),true,alias);
  const parsed=parseLogCommand('/log '+alias,{now:at});assert.equal(parsed.ok,true,alias);assert.equal(parsed.event.category,category,alias);
  const result=validateJournalCandidate(sourceCandidate(category,alias),{sourceText:alias,timezone:'Asia/Taipei',now:at});assert.equal(result.status,'ACCEPT',category+': '+result.reasons?.join(','));
  assert.equal(associationQuestion(alias+' association'),category,alias);
 }
 assert.equal(parseLogCommand('/log 三溫暖',{now:at}).event.category,'sauna');
 assert.equal(parseLogCommand('/log hôm qua ngủ trưa',{now:at}).event.healthDate,addDays(today,-1));
 assert.equal(parseLogCommand('/log coffee',{now:at}).event.subtype,'coffee');
 assert.equal(parseLogCommand('/log latemeal',{now:at}).event.category,'late_meal');
});

test('E3 new natural-language negatives cannot become affirmative records',()=>{
 for(const [category,aliases] of Object.entries(newAliases))for(const text of ['沒有'+aliases[0],'no '+aliases[1],'không '+aliases[2]]){
  assert.notEqual(validateJournalCandidate(sourceCandidate(category,text),{sourceText:text,timezone:'Asia/Taipei',now:at}).status,'ACCEPT',category);
 }
 for(const [category,text] of [['nap','我有午睡'],['meditation','我有冥想'],['nap','Tôi có ngủ trưa']])assert.equal(validateJournalCandidate(sourceCandidate(category,text),{sourceText:text,timezone:'Asia/Taipei',now:at}).status,'ACCEPT');
});

test('E3 all 19 topics appear in tracking preferences with independent exclusion controls',()=>{
 const preferences={topics_json:JSON.stringify(TOPICS),excluded_topics_json:'[]',daily_enabled:1,weekly_enabled:1,coach_enabled:0,coach_topics_json:'[]',revision:1};
 for(const locale of locales){const card=journalCard({kind:'PREFERENCES'},{locale,preferences}),actions=card.buttons.flat().map(b=>b.action);
  for(const topic of TOPICS){assert.ok(actions.includes('prefs:topic:'+topic+':0:1'));assert.ok(actions.includes('prefs:exclude:'+topic+':1:1'));}
  assert.match(card.text,/3/);
 }
});

test('E3 all 19 topics participate in weekly summaries and the existing association analysis',()=>{
 const input=associationInput(),view=calculateAssociations(input);assert.equal(view.topics.length,19);
 for(const topic of view.topics){assert.equal(topic.status,'ASSOCIATION');assert.equal(topic.exposed,6);assert.equal(topic.unexposed,6);}
 const summary=summarizeJournalWeek({facts:input.facts,history:[],topics:TOPICS,startDate:addDays(today,-7),endDate:addDays(today,-1)});
 summary.onDemand=view;
 for(const locale of locales){const weekly=renderJournalWeek(summary,locale).text,insights=renderAssociations(view,locale);
  for(const [index,topic] of TOPICS.entries()){assert.ok(summary.frequency[topic]>0);assert.ok(summary.coverage[topic]>0);assert.ok(weekly.includes(JOURNAL_COPY[locale].topics[index]));assert.ok(insights.includes(JOURNAL_COPY[locale].topics[index]));}
  assert.doesNotMatch(weekly,/undefined/);
 }
});

test('E3 all 19 topics use the existing insight memory writer and localized renderer',async testContext=>{
 const f=await stage7Fixture(testContext,{now:()=>at});
 await updateAssociationMemory({db:f.db,user:f.user,reader:{assertFresh:async()=>true},view:calculateAssociations(associationInput()),now:at});
 const rows=await latestMemory(f.db,'a');assert.equal(rows.length,19);
 for(const topic of TOPICS){const row=rows.find(row=>row.subject.includes(':'+topic+':'));assert.ok(row);for(const locale of locales)assert.ok(renderMemory(row,locale,at).includes(JOURNAL_COPY[locale].topics[TOPICS.indexOf(topic)]));}
});

test('E3 typed public Beta presentation permits each registered factor in all three locales',async()=>{
 for(const category of TOPICS)for(const locale of locales){
  const db={getUser:async()=>({id:'a'}),getLocale:async()=>locale},stores={withContext:async(id,mode,work)=>work({userId:id}),assertCurrent:async()=>true,betaSummary:{readCurrent:async()=>({userId:'a',executionMode:'SHADOW',episodes:[],insights:[{status:'SUPPORTED',claim:`${category} has been repeatedly associated in your data with lower recovery_score.`}]})}};
  const p=createPublicBetaPresentation({db,stores,policy:publicBetaPolicy({mode:'all'}),runtimeCapability:authorizePublicBetaRuntime({executionMode:'SHADOW'})});
  const text=await p.summary({userId:'a',now:at});assert.ok(text?.includes(labelForCategory(category,locale)),category+' '+locale);
 }
});

test('E3 factor integrations retain the shared registry instead of silent seven-topic allowlists',()=>{
 for(const name of ['stage5PresentationReader','publicBeta','companionCoachContext','proactiveReanalysis','bot/answer','bot/commands'])assert.match(readFileSync(new URL('../src/'+name+'.js',import.meta.url),'utf8'),/CATEGORY_FACTOR_KEYS/,name);
 assert.match(readFileSync(new URL('../src/healthQuery.js',import.meta.url),'utf8'),/\.\.\.JOURNAL_TOPICS/);
 for(const topic of TOPICS){assert.ok(CATEGORY_FACTOR_KEYS[topic]);assert.ok(JOURNAL_TOPIC_ALIASES[topic].length>=3);}
});

test('E3 ordinary sickness wording and affirmative answers do not trigger urgent-symptom handling',()=>{
 for(const locale of locales)for(const text of [...JOURNAL_COPY[locale].questionVariants[TOPICS.indexOf('sickness')],JOURNAL_COPY[locale].yes,...newAliases.sickness]){
  assert.equal(emergencyKeywordHit(text),false);assert.equal(assessUrgency(text).urgent,false,text);
 }
 // The new topic does not weaken the existing emergency response.
 for(const text of ['胸痛','chest pain','đau ngực'])assert.equal(emergencyKeywordHit(text),true);
});


test('E3 healthQuery includes every registered lifestyle factor while withholding unknown factors',async()=>{
 const data=bodyInput({asOf:at.getTime()}),db={getSleeps:async()=>data.sources.sleep,getRecoveries:async()=>data.sources.recovery,
  getCycles:async()=>data.sources.cycle,getWorkouts:async()=>[],getLatestBodyMeasurement:async()=>null,
  getJournalEvents:async()=>[...TOPICS,'unknown_private_factor'].map(category=>({category,health_date:today,event_at:at.toISOString()}))};
 const query=createHealthQuery({db,userId:'a',timezone:'Asia/Taipei',now:at});
 const result=await query.causeExplanation();assert.equal(result.contributors.length,19);
 assert.deepEqual(new Set(result.contributors.map(c=>c.category)),new Set(TOPICS));
});

test('E3 Stage5 typed reader renders supported evidence for all 19 topics and all three locales',async()=>{
 const user={id:'a',status:'ACTIVE',lifecycleGeneration:1},state={id:'a',status:'ACTIVE',timezone:'Asia/Taipei',lifecycle_generation:1,auth_generation:1,pending_purge_count:0,onboarding_state:'READY',source_generation:1};
 const computation={input_generation:1,last_completed_generation:1,source_generation_seen:1,revision:1};
 for(const category of TOPICS)for(const locale of locales){
  const insight={status:'SUPPORTED',claim:`${category} has been repeatedly associated in your data with lower recovery_score.`,expires_at:new Date(at.getTime()+3600000).toISOString()};
  const stores={withContext:async(id,mode,work)=>work({userId:id}),assertCurrent:async()=>true,
   betaSummary:{readCurrent:async()=>({userId:'a',executionMode:'SHADOW',episodes:[],insights:[{...insight,resultId:'synthetic-insight'}]})},
   insights:{read:async()=>({row:insight,revision:{supporting_evidence_ids_json:'["synthetic-evidence"]'}})},
   readArtifact:async(context,table)=>({row:table==='evidence_items'?{run_id:'synthetic-run',privacy_artifact_id:'synthetic-privacy',quality:'AVAILABLE',causal_status:'ASSOCIATION_ONLY',exposed_count:6,confirmed_unexposed_count:6,provenance_json:JSON.stringify({method:'EXPOSED_VS_CONFIRMED_UNEXPOSED'})}:{state:'COMPLETED',sample_count:12,window_start_utc:'2026-09-01',window_end_utc:today}})};
  const db={transaction:async work=>work(),resolveUserByChatId:async()=>({user}),getUser:async()=>user,getLocale:async()=>locale,getProfileRevision:async()=>1,admitRuntime:async()=>33,requireRuntimeAdmission:()=>33,
   raw:{execute:async({sql})=>({rows:sql.includes('FROM users')?[state]:sql.includes('FROM phase4_computation_state')?[computation]:[]})}};
  const reader=createStage5PresentationReader({db,stores,keys:{lookup:value=>JSON.stringify(value)},eligible:id=>id==='a',now:()=>at});
  const reply=await reader.handle({text:'/insights phase4',user,chatId:'123'});assert.equal(reply.stage5PresentationStatus,'CURRENT',category+' '+locale);assert.ok(reply.text.includes(labelForCategory(category,locale)));
 }
});


function naturalCoach(category,onParse=()=>{}){return {
 json:async({purpose})=>{if(purpose===AI_PURPOSE.JOURNAL_PARSE){onParse();return {category,asserted:true,about_self:true,negated:false,hypothetical:false,confidence:1,time_precision:'unknown',date_explicit:false,day_offset:0};}return {intent:'unknown'};},
 ask:async()=> 'Synthetic reply',
};}
function naturalRouter(category,locale='en'){
 const writes=[];let parses=0;
 const db={getLocale:async()=>locale,getOpenPendingQuestion:async()=>null,addJournalEvent:async(id,event)=>{writes.push({id,event});return 1;},getCapabilities:async()=>[],getAllSyncState:async()=>[]};
 const router=createRouter({db,coachFor:()=>naturalCoach(category,()=>parses++),now:()=>at});
 return {writes,parses:()=>parses,handle:text=>router.handle({text,chatId:'123',user:{id:'a',timezone:'Asia/Taipei'}})};
}
test('E3 actual router records new registered self reports in all three languages',async()=>{
 const reports={
  screen_before_bed:['我有睡前滑手機','I used my phone before bed','Tôi có dùng điện thoại trước khi ngủ'],nap:['我有午睡','I napped','Tôi có ngủ trưa'],
  meditation:['我有冥想','I meditated','Tôi có thiền'],hydration:['我有喝夠水','I drank enough water','Tôi có uống đủ nước'],
  late_sweets:['我有晚上吃甜食','I had late sweets','Tôi có ăn đồ ngọt buổi tối'],morning_sunlight:['我有早上曬太陽','I got morning sunlight','Tôi có đón nắng buổi sáng'],
  sauna:['我有泡澡','I had a hot bath','Tôi có xông hơi'],cold_shower:['我有冷水澡','I had a cold shower','Tôi có tắm nước lạnh'],
  big_meal:['我有吃很飽','I had a big meal','Tôi có ăn rất no'],sickness:['我有不舒服','I felt unwell','Tôi không khỏe'],
  late_work:['我有加班','I worked late','Tôi có làm thêm giờ'],social:['我有聚會','I attended a gathering','Tôi có tụ họp'],
 };
 for(const [category,texts] of Object.entries(reports))for(const [index,text] of texts.entries()){
  const f=naturalRouter(category,locales[index]);await f.handle(text);assert.equal(f.parses(),1,category+' '+locales[index]);assert.equal(f.writes.length,1,category+' '+locales[index]);assert.equal(f.writes[0].event.category,category);
 }
});

test('E3 loose aliases recognize a topic without inventing sufficiency or time qualifiers',async()=>{
 for(const [category,texts] of Object.entries({hydration:['喝水','drank water','uống nước'],screen_before_bed:['滑手機','lướt điện thoại'],morning_sunlight:['曬太陽','đón nắng'],late_meal:['晚餐']}))for(const text of texts){
  assert.equal(journalTopicInText(text),category);
  assert.equal(parseLogCommand('/log '+text,{now:at}).error,'topic_detail_required');
  assert.notEqual(validateJournalCandidate(sourceCandidate(category,text),{sourceText:text,timezone:'Asia/Taipei',now:at}).status,'ACCEPT');
  const f=naturalRouter(category);const reply=await f.handle('/log '+text);assert.equal(f.writes.length,0);assert.match(reply,/not been saved/);
 }
});

test('E3 actual router rejects questions, third-party, uncertain and negative statements despite a false affirmative model proposal',async()=>{
 for(const [category,text] of [['nap','I did not nap'],['nap','Tôi không ngủ trưa'],['nap','我沒有午睡'],['meditation','Does meditation help?'],['meditation','Tôi có thiền không?'],['meditation','My friend meditated'],['meditation','Maybe I meditated'],['meditation','Tôi không chắc đã thiền'],['meditation','An article about meditation'],['meditation','I read about meditation'],['meditation','Tôi đọc bài viết về thiền']]){
  const f=naturalRouter(category);await f.handle(text);assert.equal(f.writes.length,0,text);
 }
 for(const text of ['I did not nap','Tôi không ngủ trưa']){
  const parsed=await parseNaturalJournal({text,now:at,timezone:'Asia/Taipei',coach:naturalCoach('nap'),subjectEstablished:true});assert.equal(parsed.ok,false,text);
 }
 for(const [locale,text] of [['zh-TW','我冥想後胸痛'],['en','I meditated and have chest pain'],['vi','Tôi thiền và đau ngực']]){
  const f=naturalRouter('meditation',locale);await f.handle(text);assert.equal(f.writes.length,0);assert.equal(f.parses(),0);
 }
});
