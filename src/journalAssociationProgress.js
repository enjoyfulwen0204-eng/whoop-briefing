import {addDays} from './time.js';
import {JOURNAL_COPY,TOPICS,TOPIC_ICONS,presentationLocale} from './stage7Registry.js';

// The daily questions and the existing on-demand calculation share these
// observation requirements. Reaching them does not bypass metric quality gates.
export const ASSOCIATION_WINDOW_DAYS=90;
export const ASSOCIATION_MIN_DAYS_PER_GROUP=5;

/** One explicit, unambiguous exposure per day. Corrections must already have
 * resolved to current facts; duplicates never add observations. */
export const associationExposure=state=>state==='EXPOSED'||state==='CONFIRMED_UNEXPOSED';
export function journalExposureDays(facts,{topic,fromDate,toDate}){
 const byDate=new Map();
 for(const fact of facts){
  if(fact.category!==topic||fact.fact_status!=='ACTIVE'||fact.content_state!=='PRESENT'
   ||!associationExposure(fact.exposure_state)
   ||fact.health_date<fromDate||fact.health_date>toDate)continue;
  if(!byDate.has(fact.health_date))byDate.set(fact.health_date,new Set());
  byDate.get(fact.health_date).add(fact.exposure_state);
 }
 return new Map([...byDate].filter(([,states])=>states.size===1).map(([date,states])=>[date,[...states][0]]));
}

export function journalAssociationProgress({facts,topics=TOPICS,targetDate}){
 const fromDate=addDays(targetDate,1-ASSOCIATION_WINDOW_DAYS);
 return topics.map(topic=>{
  const observations=journalExposureDays(facts,{topic,fromDate,toDate:targetDate});
  const exposed=[...observations.values()].filter(v=>v==='EXPOSED').length,unexposed=observations.size-exposed;
  const missingYes=Math.max(0,ASSOCIATION_MIN_DAYS_PER_GROUP-exposed),missingNo=Math.max(0,ASSOCIATION_MIN_DAYS_PER_GROUP-unexposed);
  return {topic,exposed,unexposed,missingYes,missingNo,remaining:missingYes+missingNo,ready:missingYes+missingNo===0,
   windowDays:ASSOCIATION_WINDOW_DAYS,minDays:ASSOCIATION_MIN_DAYS_PER_GROUP};
 });
}

/** Bound each authorized read without truncating a 90-day, 19-topic journal.
 * No unvalidated direct DB read or larger store page is introduced. */
export async function readJournalAssociationFacts(journal,context,{targetDate}){
 const whole=await journal.list(context,{limit:500,fromDate:addDays(targetDate,1-ASSOCIATION_WINDOW_DAYS),toDate:targetDate});
 if(whole.length<500)return whole;
 const facts=[];
 for(let offset=0;offset<ASSOCIATION_WINDOW_DAYS;offset+=14){
  const toDate=addDays(targetDate,-offset),fromDate=addDays(targetDate,-Math.min(offset+13,ASSOCIATION_WINDOW_DAYS-1));
  const page=await journal.list(context,{limit:500,fromDate,toDate});
  if(page.length===500)throw Object.assign(Error('ASSOCIATION_FACT_BOUNDS'),{code:'ASSOCIATION_FACT_BOUNDS'});
  facts.push(...page);
 }
 return facts;
}

export function renderJournalProgress(progress,locale='zh-TW'){
 const language=presentationLocale(locale),copy=JOURNAL_COPY[language];
 return progress.map(p=>{
  const title=`${TOPIC_ICONS[p.topic]} ${copy.topics[TOPICS.indexOf(p.topic)]}`;
  if(language==='zh-TW'){
   const next=p.ready?'記錄已達分析門檻 ✅ 可到 /insights 查看結果':`再 ${[p.missingYes?`${p.missingYes} 個「有」`:null,p.missingNo?`${p.missingNo} 個「沒有」`:null].filter(Boolean).join('、')}的日子就達分析門檻`;
   return `${title}：有 ${p.exposed} 天、沒有 ${p.unexposed} 天 → ${next}`;
  }
  if(language==='vi'){
   const next=p.ready?'Đã đủ số ngày để phân tích ✅ Xem kết quả tại /insights':`Cần thêm ${[p.missingYes?`${p.missingYes} ngày “Có”`:null,p.missingNo?`${p.missingNo} ngày “Không”`:null].filter(Boolean).join(' và ')} để đủ số ngày phân tích`;
   return `${title}: Có ${p.exposed} ngày, Không ${p.unexposed} ngày → ${next}`;
  }
  const next=p.ready?'Recording threshold reached ✅ Check /insights for results':`${[p.missingYes?`${p.missingYes} more “Yes” days`:null,p.missingNo?`${p.missingNo} more “No” days`:null].filter(Boolean).join(' and ')} to reach the analysis threshold`;
  return `${title}: Yes ${p.exposed} days, No ${p.unexposed} days → ${next}`;
 }).join('\n');
}
