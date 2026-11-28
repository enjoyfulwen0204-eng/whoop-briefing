import test from 'node:test';
import assert from 'node:assert/strict';
import {selectDailyQuestions,selectDailyQuestion,DAILY_QUESTION_COUNT} from '../src/questionEngine.js';
import {ASSOCIATION_WINDOW_DAYS,ASSOCIATION_MIN_DAYS_PER_GROUP,journalAssociationProgress,renderJournalProgress,readJournalAssociationFacts} from '../src/journalAssociationProgress.js';
import {calculateAssociations,renderAssociations} from '../src/onDemandAssociations.js';
import {TOPICS,journalQuestion} from '../src/stage7Registry.js';
import {addDays} from '../src/time.js';
const targetDate='2026-11-25',healthDay=addDays(targetDate,1);
const input=(patch={})=>({topics:TOPICS,healthDay,targetDate,...patch});
function fact(category,date,answer='YES',patch={}){return {category,health_date:date,exposure_state:answer==='YES'?'EXPOSED':'CONFIRMED_UNEXPOSED',fact_status:'ACTIVE',content_state:'PRESENT',...patch};}
function records(category,yes,no){return Array.from({length:yes+no},(_,i)=>fact(category,addDays(targetDate,-i-1),i<yes?'YES':'NO'));}
function asked(category,daysAgo,patch={}){return {category,target_date:addDays(targetDate,-daysAgo),state:'ISSUED',...patch};}
const category=(selected,topic)=>selected.find(r=>r.category===topic);

test('E3 picks at most three distinct categories for one target date; exclusions and already recorded days win',()=>{
 const knownFacts=[fact('alcohol',targetDate),fact('travel',targetDate,'NO')];
 const history=[asked('stress',0,{state:'NOT_SURE',selected_choice:'NOT_SURE'}),asked('nap',0,{state:'SKIPPED',selected_choice:'SKIPPED'})];
 const selected=selectDailyQuestions(input({knownFacts,history,excludedTopics:['caffeine','hydration']}));
 assert.equal(DAILY_QUESTION_COUNT,3);assert.equal(selected.length,3);assert.equal(new Set(selected.map(x=>x.category)).size,3);
 for(const row of selected){assert.equal(row.targetDate,targetDate);assert.ok(!['alcohol','travel','stress','nap','caffeine','hydration'].includes(row.category));}
 assert.deepEqual(selectDailyQuestions(input({topics:['alcohol'],knownFacts})),[]);
 assert.equal(selectDailyQuestion(input({topics:['alcohol'],knownFacts})),null);
 assert.equal(selectDailyQuestions(input({topics:['caffeine','stress']})).length,2);
});

test('E3 smallest two-arm deficit outranks tracking, signal and ask recency; ready topics follow unfinished topics',()=>{
 const knownFacts=[...records('alcohol',4,5),...records('caffeine',3,4),...records('stress',5,5)];
 const selected=selectDailyQuestions(input({topics:['alcohol','caffeine','travel','stress'],knownFacts,trackingTopics:['travel'],signal:{relevantTopics:['travel']},history:[asked('alcohol',2),asked('caffeine',10)]}));
 assert.deepEqual(selected.map(x=>x.category),['alcohol','caffeine','travel']);assert.equal(selected[0].remaining,1);assert.equal(selected[0].reason,'NEAR_ANALYSIS');
});

test('E3 equal deficits prioritize never asked then oldest question before tracking or signal ties',()=>{
 const selected=selectDailyQuestions(input({topics:['alcohol','caffeine','stress','travel'],history:[asked('alcohol',3),asked('caffeine',9),asked('stress',2)],trackingTopics:['stress'],signal:{relevantTopics:['stress']}}));
 assert.deepEqual(selected.map(x=>x.category),['travel','caffeine','alcohol']);
});

test('E3 consecutive-day question is excluded unless exactly one explicit day short',()=>{
 const history=[asked('alcohol',1),asked('caffeine',1),asked('travel',1)];
 const knownFacts=[...records('alcohol',4,5),...records('caffeine',4,4),...records('travel',5,5)];
 const selected=selectDailyQuestions(input({topics:['alcohol','caffeine','travel'],knownFacts,history}));
 assert.deepEqual(selected.map(x=>x.category),['alcohol']);
 assert.equal(selectDailyQuestions(input({topics:['alcohol'],knownFacts:records('alcohol',4,4),history:[asked('alcohol',2)]})).length,1);
});

test('E3 fourteen consecutive NO answers allow at most one ask per seven days, even if almost ready',()=>{
 const facts=Array.from({length:14},(_,i)=>fact('alcohol',addDays(targetDate,-i-2),'NO'));
 facts.push(...Array.from({length:4},(_,i)=>fact('alcohol',addDays(targetDate,-i-30),'YES')));
 for(const daysAgo of [1,2,6])assert.deepEqual(selectDailyQuestions(input({topics:['alcohol'],knownFacts:facts,history:[asked('alcohol',daysAgo)]})),[]);
 const eligible=selectDailyQuestions(input({topics:['alcohol'],knownFacts:facts,history:[asked('alcohol',7)]}));
 assert.equal(eligible.length,1);assert.equal(eligible[0].noStreak,14);assert.equal(eligible[0].remaining,1);
 // The answer streak, unlike analysis observations, does not expire at90 days.
 const history=Array.from({length:14},(_,i)=>asked('alcohol',2+i*7,{state:'COMPLETED',selected_choice:'NO'}));
 assert.deepEqual(selectDailyQuestions(input({topics:['alcohol'],history})),[]);
});

test('E3 YES, not-sure, skipped and conflicting answers break a NO streak; revisions do not inflate it',()=>{
 const facts=Array.from({length:14},(_,i)=>fact('alcohol',addDays(targetDate,-i-2),'NO'));
 for(const answer of ['YES','NOT_SURE','SKIPPED']){
  const history=[asked('alcohol',1,{state:answer==='YES'?'COMPLETED':answer,selected_choice:answer})];
  const selected=selectDailyQuestions(input({topics:['alcohol'],knownFacts:[...facts,...records('alcohol',4,0).map((f,i)=>({...f,health_date:addDays(targetDate,-i-30)}))],history}));
  assert.equal(selected.length,1);assert.equal(selected[0].noStreak,0);
 }
 const duplicated=Array.from({length:14},()=>fact('alcohol',addDays(targetDate,-2),'NO'));
 assert.equal(selectDailyQuestions(input({topics:['alcohol'],knownFacts:duplicated,history:[asked('alcohol',2)]}))[0].noStreak,1);
 const conflict=[...facts,fact('alcohol',addDays(targetDate,-2),'YES')];
 assert.equal(selectDailyQuestions(input({topics:['alcohol'],knownFacts:conflict,history:[asked('alcohol',2)]}))[0].noStreak,0);
});

test('E3 ranking and wording rotation are deterministic and do not mutate inputs',()=>{
 const state=input({topics:['alcohol'],history:[asked('alcohol',2,{diagnostics_json:JSON.stringify({questionRotation:42})})]});
 const snapshot=structuredClone(state),a=selectDailyQuestions(state),b=selectDailyQuestions(state);
 assert.deepEqual(a,b);assert.deepEqual(state,snapshot);assert.equal(a[0].questionRotation,43);
 for(const locale of ['zh-TW','en','vi'])assert.notEqual(journalQuestion('alcohol',locale,42),journalQuestion('alcohol',locale,43));
});

test('E3 ninety-day progress counts explicit current unique dates and excludes unknown/conflicting/redacted/old/future facts',()=>{
 const facts=[fact('alcohol',targetDate),fact('alcohol',targetDate),fact('alcohol',addDays(targetDate,-89),'NO'),fact('alcohol',addDays(targetDate,-90)),fact('alcohol',addDays(targetDate,1)),
  fact('alcohol',addDays(targetDate,-1),'NO',{fact_status:'SUPERSEDED'}),fact('alcohol',addDays(targetDate,-2),'NO',{content_state:'REDACTED'}),
  fact('alcohol',addDays(targetDate,-3),'NO',{exposure_state:'UNKNOWN'}),fact('alcohol',addDays(targetDate,-4),'YES'),fact('alcohol',addDays(targetDate,-4),'NO')];
 const p=journalAssociationProgress({facts,topics:['alcohol'],targetDate})[0];
 assert.deepEqual(p,{topic:'alcohol',exposed:1,unexposed:1,missingYes:4,missingNo:4,remaining:8,ready:false,windowDays:90,minDays:5});
 assert.equal(ASSOCIATION_WINDOW_DAYS,90);assert.equal(ASSOCIATION_MIN_DAYS_PER_GROUP,5);
});

test('E3 progress and on-demand analysis use identical observation threshold and next-day ninety-day window',()=>{
 for(const n of [4,5]){
  const facts=records('alcohol',n,5),days=facts.map((f,i)=>({health_date:addDays(f.health_date,1),hrv:i<n?45:65,recovery:70,rhr:60,sleep_performance:80}));
  const p=journalAssociationProgress({facts,topics:['alcohol'],targetDate})[0],result=calculateAssociations({facts,days,today:healthDay}),a=result.topics.find(r=>r.topic==='alcohol');
  assert.equal(p.exposed,a.exposed);assert.equal(p.unexposed,a.unexposed);assert.equal(p.ready,a.status!=='INSUFFICIENT');
  for(const locale of ['zh-TW','en','vi']){const text=renderJournalProgress([p],locale);assert.match(text,new RegExp(String(n)));assert.match(text,/5/);if(p.ready)assert.match(text,/\/insights/);else assert.match(renderAssociations(result,locale,'alcohol'),new RegExp(String(p.minDays)));}
 }
 // Enough recorded days does not grant missing/invalid WHOOP outcomes eligibility.
 assert.equal(calculateAssociations({facts:records('alcohol',5,5),days:[],today:healthDay}).topics.find(r=>r.topic==='alcohol').status,'INSUFFICIENT');
});

test('E3 progress states both deficits instead of suggesting one arm alone will make data ready',()=>{
 const progress=journalAssociationProgress({facts:records('alcohol',3,4),topics:['alcohol'],targetDate});
 assert.equal(progress[0].missingYes,2);assert.equal(progress[0].missingNo,1);
 for(const locale of ['zh-TW','en','vi']){const text=renderJournalProgress(progress,locale);assert.match(text,/2/);assert.match(text,/1/);assert.doesNotMatch(text,/\/insights/);}
});

test('E3 read helper covers all ninety days without truncating nineteen topics or exceeding store page cap',async()=>{
 const facts=Array.from({length:90},(_,i)=>TOPICS.map(topic=>fact(topic,addDays(targetDate,-i)))).flat(),calls=[];
 const journal={list:async(_context,range)=>{calls.push(range);return facts.filter(f=>f.health_date>=range.fromDate&&f.health_date<=range.toDate).slice(0,range.limit);}};
 const result=await readJournalAssociationFacts(journal,{}, {targetDate});assert.equal(result.length,1710);assert.ok(calls.length>1);
 assert.ok(calls.every(c=>c.limit===500));assert.equal(new Set(result.map(f=>f.category+f.health_date)).size,1710);
 const small={list:async()=>facts.slice(0,20)};assert.equal((await readJournalAssociationFacts(small,{}, {targetDate})).length,20);
 await assert.rejects(readJournalAssociationFacts({list:async()=>Array(500).fill(facts[0])},{},{targetDate}),/ASSOCIATION_FACT_BOUNDS/);
});
