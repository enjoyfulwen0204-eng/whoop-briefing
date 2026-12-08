import {hasServingJournalStage5Dependency} from './journalCorrectionStage5.js';
import {addDays} from './time.js';
import {associationExposure,ASSOCIATION_WINDOW_DAYS} from './journalAssociationProgress.js';
import {fail} from './phase4Core.js';
import {TOPICS} from './stage7Registry.js';
import {ASSOCIATION_METRICS} from './onDemandAssociations.js';

import {MEMORY_VERSION as b2,registeredMemory,memoryEvidence} from './associationMemory.js';
const activeLegacy=`legacy_classification IS NOT 'PHASE4' AND content_state IS NOT 'REDACTED'
  AND invalidated_at IS NULL`;
// Legacy subjects need not be unique. Only a successor in this result's own
// version chain can make it historical. Canonical B2 has one tip per topic/metric.
const chainTip=`h.id NOT IN (SELECT supersedes_id FROM health_insights WHERE user_id=? AND supersedes_id IS NOT NULL
  AND legacy_classification IS NOT 'PHASE4' AND content_state IS NOT 'REDACTED')`;
const namedInputs=`SELECT artifact_id FROM phase4_source_links WHERE user_id=? AND source_execution_mode='SHARED'
  AND source_type IN ('JOURNAL_FACT','journal_events') AND source_id=? AND artifact_type=?
  AND artifact_execution_mode IN ('SHARED','SHADOW') AND unlinked_at IS NULL`;

function inWindow(day,today) {
  return typeof day==='string' && /^\d{4}-\d\d-\d\d$/.test(today)
    && day>=addDays(today,-ASSOCIATION_WINDOW_DAYS) && day<today;
}

function pairedDay(evidence,day){
 const mask=evidence.pairedJournalDayMask;
 if(typeof mask!=='string'||mask.length!==ASSOCIATION_WINDOW_DAYS||/[^01]/.test(mask))return true;
 const today=evidence.view?.today??evidence.evaluatedDay;
 // YYYY-MM-DD is a civil day here. UTC midnight maps each to an integer index
 // without applying the host time zone or a daylight-saving offset.
 const index=(Date.parse(today)-Date.parse(day))/86400000-1;
 return mask[index]==='1';
}

// Compare the marginal before/after classification of each affected local day.
// A second identical assertion still supplies the same observation; UNKNOWN never
// becomes an unexposed day. No raw WHOOP value is needed for this proof.
async function changedCohorts(client,{userId,logicalFactId,priorCategory,healthDate,priorExposure,priorArtifactId}){
 if(!logicalFactId)return {changes:[{topic:priorCategory,date:healthDate}],ids:new Set([priorArtifactId])};
 const revisions=(await client.execute({sql:`SELECT privacy_artifact_id,created_at FROM journal_events
   WHERE user_id=? AND logical_fact_id=? ORDER BY revision LIMIT 501`,args:[userId,logicalFactId]})).rows;
 const next=(await client.execute({sql:`SELECT category,health_date,exposure_state FROM journal_events
   WHERE user_id=? AND logical_fact_id=? AND fact_status='ACTIVE' AND content_state='PRESENT'`,args:[userId,logicalFactId]})).rows[0];
 const before={topic:priorCategory,date:healthDate,state:priorExposure};
 const after=next?{topic:next.category,date:next.health_date,state:next.exposure_state}:null;
 const days=[before];
 if(after&&(after.topic!==before.topic||after.date!==before.date))days.push(after);
 const changes=[];
 for(const {topic,date} of days){
  if(!TOPICS.includes(topic))continue;
  const siblings=(await client.execute({sql:`SELECT DISTINCT exposure_state FROM journal_events WHERE user_id=?
   AND category=? AND health_date=? AND logical_fact_id IS NOT ? AND fact_status='ACTIVE' AND content_state='PRESENT'
   AND exposure_state IN ('EXPOSED','CONFIRMED_UNEXPOSED')`,args:[userId,topic,date,logicalFactId]})).rows.map(r=>r.exposure_state);
  const group=current=>{
   const states=new Set(siblings);
   if(current?.topic===topic&&current.date===date&&associationExposure(current.state))states.add(current.state);
   return states.size===1?[...states][0]:null;
  };
  const previous=group(before),updated=group(after);
  if(previous!==updated)changes.push({topic,date,addition:previous===null&&updated!==null});
 }
 return {changes,ids:revisions.length>500?null:new Set([priorArtifactId,...revisions.map(r=>r.privacy_artifact_id)]),created:revisions[0]?.created_at};
}

// Runs in the same transaction as the new active revision. Retain the evidence,
// history and all pre-existing links. The existing workers replace current results.
export async function invalidateJournalCorrection(core,{userId,logicalFactId,priorArtifactId,healthDate,priorCategory,priorExposure,
  generation,purgeGeneration,at}) {
  if (!core.processing.active() || !userId || !priorArtifactId || !Number.isSafeInteger(generation)) fail('PHASE4_TRANSACTION_REQUIRED');
  const {client}=core;
  const state=(await client.execute({sql:`SELECT source_generation,purge_generation,pending_purge_count
    FROM phase4_user_state WHERE user_id=?`,args:[userId]})).rows[0];
  if(state?.source_generation!==generation||state.purge_generation<purgeGeneration||state.pending_purge_count<1)fail('PHASE4_PURGE_FENCED');
  // B2 is the only registered automatic legacy writer. On an unrecognized
  // exact dependency, roll back T1 instead of making an unrebuildable stale row.
  const named=[userId,priorArtifactId,'health_insights'];
  const limit=TOPICS.length*ASSOCIATION_METRICS.length;
  const candidates=(await client.execute({sql:`WITH named AS (${namedInputs})
    SELECT h.id,h.subject,h.insight_type,h.status,h.evidence_json,h.last_recalculated_at,h.privacy_artifact_id IN (SELECT artifact_id FROM named) exact
    FROM health_insights h WHERE h.user_id=? AND ${activeLegacy} AND ${chainTip}
    AND (h.privacy_artifact_id IN (SELECT artifact_id FROM named)
      OR (h.insight_type='journal_association' AND substr(h.subject,1,?)=?)) LIMIT ?`,
    args:[...named,userId,userId,b2.length+1,b2+':',limit+1]})).rows;
  if(candidates.length>limit)fail('JOURNAL_LEGACY_REBUILD_UNAVAILABLE');
  let affected=0,cohorts;
  for(const row of candidates) {
    const evidence=memoryEvidence(row);
    if(!registeredMemory(row,evidence)){
      if(row.exact&&row.status!=='RETIRED')fail('JOURNAL_LEGACY_REBUILD_UNAVAILABLE');
      continue;
    }
    cohorts??=await changedCohorts(client,{userId,logicalFactId,priorCategory,healthDate,priorExposure,priorArtifactId});
    if(cohorts.created&&row.last_recalculated_at&&cohorts.created>row.last_recalculated_at&&!row.exact)continue;
    const relevant=cohorts.changes.some(change=>change.topic===evidence.topic&&inWindow(change.date,evidence.view?.today??evidence.evaluatedDay)
      &&pairedDay(evidence,change.date)
      &&(row.exact||change.addition||!cohorts.ids||!Array.isArray(evidence.inputFactRefs)||evidence.inputFactRefs.some(id=>cohorts.ids.has(id))));
    if(!relevant)continue;
    await client.execute({sql:'UPDATE health_insights SET invalidated_at=? WHERE user_id=? AND id=? AND invalidated_at IS NULL',
      args:[at,userId,row.id]});
    affected++;
  }
  // The profile admits the typed SHADOW reader but has no per-result Stage 6 writer.
  // Keep a directly dependent, published result fenced for a certified rebuild.
  if(await hasServingJournalStage5Dependency(core,{userId,priorArtifactId,at,generation}))
    fail('JOURNAL_SHADOW_REBUILD_UNAVAILABLE');
  // A previously lagging mode must keep its own outstanding source fence.
  // SHADOW uses a single generation and the existing signed producer/queue.
  // Do not edit results in place or create a job for a historical-only match.
  await client.execute({sql:`UPDATE phase4_computation_state SET source_generation_seen=?,revision=revision+1,updated_at=?
    WHERE user_id=? AND source_generation_seen=?`,args:[generation,at,userId,generation-1]});
  return {legacyInvalidated:affected,shadowInvalidated:0};
}
