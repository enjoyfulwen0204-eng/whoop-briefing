import {recordInsight,reviseInsight,nextStatusFor,statusFromEvidence} from './healthMemory.js';
import {localDate} from './time.js';
import {dataQualityOf} from './analytics/correlation.js';
import {TOPICS} from './stage7Registry.js';
import {ASSOCIATION_METRICS,associationFactRefs,associationPairMask,renderAssociations} from './onDemandAssociations.js';
import {currentExecutionBudget} from './executionBudget.js';

export const MEMORY_VERSION='b2-memory-v1';
export const INSIGHT_ICONS=Object.freeze({EMERGING:'🔎',SUPPORTED:'✅',WEAKENED:'⚠️',RETIRED:'❌'});
export const INSIGHT_PRIORITY=Object.freeze({SUPPORTED:0,RETIRED:0,EMERGING:1,WEAKENED:2});
const copy={
 'zh-TW':{EMERGING:'初步',SUPPORTED:'確立',WEAKENED:'變弱',RETIRED:'已推翻',title:'🧠 洞察更新',since:'開始觀察',weeks:'週',retired:'推翻日期',caution:'個人觀察不代表因果；還需要持續記錄。'},
 en:{EMERGING:'Emerging',SUPPORTED:'Supported',WEAKENED:'Weakened',RETIRED:'Retired',title:'🧠 Insight update',since:'First observed',weeks:'weeks',retired:'Retired',caution:'Personal observations do not establish causation; keep recording.'},
 vi:{EMERGING:'Sơ bộ',SUPPORTED:'Được hỗ trợ',WEAKENED:'Yếu đi',RETIRED:'Đã bác bỏ',title:'🧠 Cập nhật nhận định',since:'Ghi nhận từ',weeks:'tuần',retired:'Ngày bác bỏ',caution:'Quan sát cá nhân không chứng minh nhân quả; cần tiếp tục ghi chép.'},
};
export function memoryEvidence(row){try{const e=JSON.parse(row.evidence_json);return e?.version===MEMORY_VERSION?e:null;}catch{return null;}}
export function registeredMemory(row,evidence=memoryEvidence(row)){
 return row.insight_type==='journal_association'&&evidence?.version===MEMORY_VERSION&&TOPICS.includes(evidence.topic)
  &&ASSOCIATION_METRICS.includes(evidence.metric)&&row.subject===`${MEMORY_VERSION}:${evidence.topic}:${evidence.metric}`;
}
async function memoryTips(db,id,accepts){
 const rows=await db.getRecentInsights(id);if(rows.length>500)throw Error('INSIGHT_HISTORY_BOUNDS');
 const seen=new Set();return rows.filter(row=>{if(!accepts(row)||seen.has(row.subject))return false;seen.add(row.subject);return true;});
}
// Previously published B2 views still participate in presentation and its
// send-time snapshot checks. A write requires the exact registered recipe.
export function latestMemory(db,id){return memoryTips(db,id,memoryEvidence);}
// The invalidated tip is the durable recomputation request. A committed successor
// consumes it atomically. A budget cutoff or failed read leaves it for the next night.
async function staleMemory(db,id,subject=null){
 const rows=(await db.raw.execute({sql:`SELECT id,version,subject,status,first_detected_at,insight_type,evidence_json FROM health_insights h
  WHERE user_id=? AND insight_type='journal_association' AND substr(subject,1,?)=?
  AND invalidated_at IS NOT NULL AND legacy_classification IS NOT 'PHASE4' AND content_state IS NOT 'REDACTED'
  AND h.id NOT IN (SELECT supersedes_id FROM health_insights WHERE user_id=? AND supersedes_id IS NOT NULL AND legacy_classification IS NOT 'PHASE4' AND content_state IS NOT 'REDACTED')
  ${subject?'AND subject=?':''} LIMIT 501`,args:[id,MEMORY_VERSION.length+1,MEMORY_VERSION+':',id,...(subject?[subject]:[])]})).rows;
 if(rows.length>500)throw Error('INSIGHT_HISTORY_BOUNDS');
 return rows.filter(row=>registeredMemory(row));
}
export async function hasPendingAssociationMemory(db,id){
 return (await staleMemory(db,id)).some(row=>row.status!=='RETIRED');
}
function evaluateMemory(view,topic,metricName){
 const metric=topic.evidence?.find(m=>m.metric===metricName);
 const measured=Number.isFinite(metric?.effectSize);
 const shown=topic.metrics.filter(m=>measured&&m.metric===metricName);
 const persistedTopic={...topic,evidence:undefined,metrics:shown};
 // A different eligible metric cannot establish this one's association.
 if(!measured)persistedTopic.status='INSUFFICIENT';
 const evidence={version:MEMORY_VERSION,topic:topic.topic,metric:metricName,n:measured?metric.n:0,
  exposed:measured?metric.exposed:topic.exposed,unexposed:measured?metric.unexposed:topic.unexposed,
  pearson:measured?metric.effectSize:null,difference:measured?metric.difference:null,view:{today:view.today,topics:[persistedTopic]}};
 const refs=view[associationFactRefs]?.get(topic.topic);
 if(refs)evidence.inputFactRefs=[...refs].sort();
 if(view[associationPairMask])evidence.pairedJournalDayMask=view[associationPairMask];
 return {insightType:'journal_association',subject:`${MEMORY_VERSION}:${topic.topic}:${metricName}`,
  statement:renderAssociations(evidence.view,'en'),evidence,sampleCount:evidence.n,
  effectSize:measured?(shown.length?metric.effectSize:0):null};
}
export async function updateAssociationMemory({db,user,reader,view,now=new Date()}){
 const day=localDate(now,user.timezone),held=await staleMemory(db,user.id);
 for(const topic of view.topics){
  const prefix=`${MEMORY_VERSION}:${topic.topic}:`;
  const metrics=new Set((topic.evidence??[]).filter(metric=>Number.isFinite(metric.effectSize)).map(metric=>metric.metric));
  for(const row of held)if(row.status!=='RETIRED'&&row.subject.startsWith(prefix))metrics.add(row.subject.slice(prefix.length));
  for(const metric of metrics){
   if(currentExecutionBudget()&&currentExecutionBudget().remainingMs()<10000)return {status:'PARTIAL'};
   await db.transaction(async()=>{
    await reader.assertFresh(user.id,view);
    await db.assertAccountActive(user.id,user.lifecycleGeneration);
    const payload=evaluateMemory(view,topic,metric);
    const {subject,evidence}=payload;
    evidence.evaluatedDay=day;
    const pending=held.some(row=>row.subject===subject)?(await staleMemory(db,user.id,subject))[0]:null;
    if(pending?.status==='RETIRED')return; // Withdrawn terminal notification; never resurrect its topic.
    if(pending){
     // Re-derive confidence from corrected inputs, preserving the old result and
     // version chain even when the fresh calculation no longer has enough days.
     evidence.statusChangedAt=null;
     await db.createInsight(user.id,{...payload,version:pending.version+1,supersedesId:pending.id,
      firstDetectedAt:pending.first_detected_at,status:statusFromEvidence(payload),confidence:dataQualityOf(payload.sampleCount)},{now});
    }else{
     const current=(await memoryTips(db,user.id,registeredMemory)).find(row=>row.subject===subject);
     if(current&&(memoryEvidence(current)?.evaluatedDay===day||current.status==='RETIRED'))return;
     const unchanged=current&&nextStatusFor(current.status,{sampleCount:payload.sampleCount,effectSize:payload.effectSize,previousEffectSize:current.effect_size})===current.status;
     evidence.statusChangedAt=unchanged?memoryEvidence(current)?.statusChangedAt??null:now.toISOString();
     if(current){
      const revised=await reviseInsight(db,user.id,current.id,payload,{now});
      if(!revised.ok)throw Object.assign(Error('INSIGHT_REVISION_FENCED'),{code:'INSIGHT_REVISION_FENCED'});
     }else if(evidence.view.topics[0].metrics.length)await recordInsight(db,user.id,payload,{now});
    }
    await reader.assertFresh(user.id,view);
   });
  }
 }
 return {status:'SUCCESS'};
}
export function renderMemory(row,locale='zh-TW',now=new Date()){
 const c=copy[locale]??copy.en,e=memoryEvidence(row);if(!e||!INSIGHT_ICONS[row.status])return null;
 const date=String(row.first_detected_at).slice(0,10),weeks=Math.max(0,Math.floor((now-Date.parse(row.first_detected_at))/604800000));
 return [`${c.title}：${INSIGHT_ICONS[row.status]} ${c[row.status]}`,renderAssociations(e.view,locale),
  `${c.since} ${date} · ${weeks} ${c.weeks}`,
  ...(row.status==='RETIRED'?[`${c.retired} ${String(row.retired_at??row.last_recalculated_at).slice(0,10)}`]:[]),c.caution].join('\n');
}
export function selectMemoryChange(rows,weekStart,notified=new Set()){
 return rows.filter(r=>INSIGHT_ICONS[r.status]&&!notified.has(`${r.id}:${r.version}`)
   &&Date.parse(memoryEvidence(r)?.statusChangedAt)>=Date.parse(weekStart))
  .sort((a,b)=>INSIGHT_PRIORITY[a.status]-INSIGHT_PRIORITY[b.status]||a.id-b.id)[0]??null;
}
