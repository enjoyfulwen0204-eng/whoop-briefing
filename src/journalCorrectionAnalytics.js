import {addDays} from './time.js';
import {ASSOCIATION_WINDOW_DAYS} from './journalAssociationProgress.js';
import {createPhase4QueueStore} from './phase4QueueStore.js';
import {fail} from './phase4Core.js';
import {TOPICS} from './stage7Registry.js';
import {ASSOCIATION_METRICS} from './onDemandAssociations.js';

const b2='b2-memory-v1';
const activeLegacy=`legacy_classification IS NOT 'PHASE4' AND content_state IS NOT 'REDACTED'
  AND invalidated_at IS NULL`;
const legacyTip=`NOT EXISTS(SELECT 1 FROM health_insights newer WHERE newer.user_id=h.user_id
  AND newer.subject=h.subject AND newer.id>h.id)`;
const namedInputs=`SELECT artifact_id FROM phase4_source_links WHERE user_id=? AND source_execution_mode='SHARED'
  AND source_type IN ('JOURNAL_FACT','journal_events') AND source_id=? AND artifact_type=?
  AND artifact_execution_mode IN ('SHARED','SHADOW') AND unlinked_at IS NULL`;

function inWindow(day,today) {
  return typeof day==='string' && /^\d{4}-\d\d-\d\d$/.test(today)
    && day>=addDays(today,-ASSOCIATION_WINDOW_DAYS) && day<today;
}

// Runs in the same transaction as the new active revision. Retain the evidence,
// history and all pre-existing links. The existing workers replace current results.
export async function invalidateJournalCorrection(core,{userId,priorArtifactId,healthDate,priorCategory,
  generation,purgeGeneration,at}) {
  if (!core.processing.active() || !userId || !priorArtifactId || !Number.isSafeInteger(generation)) fail('PHASE4_TRANSACTION_REQUIRED');
  const {client}=core;
  const state=(await client.execute({sql:`SELECT source_generation,purge_generation,pending_purge_count
    FROM phase4_user_state WHERE user_id=?`,args:[userId]})).rows[0];
  if(state?.source_generation!==generation||state.purge_generation<purgeGeneration||state.pending_purge_count<1)fail('PHASE4_PURGE_FENCED');
  const named=[userId,priorArtifactId,'health_insights'];
  const explicit=await client.execute({sql:`UPDATE health_insights AS h SET invalidated_at=?
    WHERE user_id=? AND ${activeLegacy} AND (status<>'RETIRED' OR substr(subject,1,?)=?) AND ${legacyTip} AND privacy_artifact_id IN (${namedInputs})`,
    args:[at,userId,b2.length+1,b2+':',...named]});
  // Existing B2 releases persisted topic and evaluation day but not input revisions.
  // Only the latest potentially affected topic/window is held for re-evaluation.
  const candidates=(await client.execute({sql:`SELECT id,subject,evidence_json FROM health_insights h WHERE user_id=?
    AND ${activeLegacy} AND insight_type='journal_association' AND ${legacyTip}
    AND substr(subject,1,?)=? AND json_valid(evidence_json) LIMIT ?`,args:[userId,b2.length+1,b2+':',TOPICS.length*ASSOCIATION_METRICS.length+1]})).rows;
  if(candidates.length>TOPICS.length*ASSOCIATION_METRICS.length)fail('INSIGHT_HISTORY_BOUNDS');
  let affected=0;
  for(const row of candidates) {
    const evidence=JSON.parse(row.evidence_json);
    if(evidence.version!==b2||evidence.topic!==priorCategory||!inWindow(healthDate,evidence.view?.today??evidence.evaluatedDay))continue;
    if(Array.isArray(evidence.inputFactRefs)&&!evidence.inputFactRefs.includes(priorArtifactId))continue;
    await client.execute({sql:'UPDATE health_insights SET invalidated_at=? WHERE user_id=? AND id=? AND invalidated_at IS NULL',
      args:[at,userId,row.id]});
    affected++;
  }
  // A retained evidence run (or its historical links) alone is not a serving
  // result. Follow just the current SHADOW insight revision and episode evidence.
  // A correction-aware refresh needs the old logical rows as immutable history.
  const consumers=(await client.execute({sql:`WITH scope(uid,fact,at) AS (VALUES (?,?,?)),
    computation AS (SELECT c.* FROM phase4_computation_state c,scope s
      WHERE c.user_id=s.uid AND c.execution_mode='SHADOW'),
    direct AS (SELECT l.artifact_type,l.artifact_id,l.relationship FROM phase4_source_links l,scope s
      WHERE l.user_id=s.uid AND l.artifact_execution_mode='SHADOW' AND l.source_execution_mode='SHARED'
        AND l.artifact_type IN ('observation_episodes','health_insights','insight_revisions','evidence_items','evidence_runs')
        AND l.source_type IN ('JOURNAL_FACT','journal_events') AND l.source_id=s.fact AND l.unlinked_at IS NULL),
    changed_items AS (SELECT i.evidence_item_id FROM evidence_items i
      JOIN evidence_runs r ON r.user_id=i.user_id AND r.execution_mode=i.execution_mode AND r.run_id=i.run_id
      JOIN computation c ON c.user_id=r.user_id AND c.execution_mode=r.execution_mode AND c.input_generation=r.input_generation
      WHERE i.content_state='PRESENT' AND i.invalidated_at IS NULL AND r.state='COMPLETED'
        AND r.content_state='PRESENT' AND r.invalidated_at IS NULL AND
        (EXISTS(SELECT 1 FROM direct WHERE artifact_type='evidence_runs' AND artifact_id=r.privacy_artifact_id)
         OR EXISTS(SELECT 1 FROM direct WHERE artifact_type='evidence_items' AND artifact_id=i.privacy_artifact_id))),
    current_insights AS (SELECT h.id FROM health_insights h
      JOIN computation c ON c.user_id=h.user_id AND c.execution_mode=h.execution_mode AND c.input_generation=h.input_generation
      JOIN insight_revisions v ON v.user_id=h.user_id AND v.execution_mode=h.execution_mode AND v.insight_id=h.id AND v.revision=h.current_revision
      WHERE h.legacy_classification='PHASE4' AND h.status IN ('EMERGING','SUPPORTED') AND h.expires_at>(SELECT at FROM scope)
        AND h.content_state='PRESENT' AND h.invalidated_at IS NULL AND
        (EXISTS(SELECT 1 FROM direct WHERE artifact_type='health_insights' AND artifact_id=h.privacy_artifact_id AND relationship='INPUT_GENERATION:'||c.input_generation)
         OR EXISTS(SELECT 1 FROM direct WHERE artifact_type='insight_revisions' AND artifact_id=v.privacy_artifact_id)
         OR EXISTS(SELECT 1 FROM json_each(v.supporting_evidence_ids_json) WHERE value IN (SELECT evidence_item_id FROM changed_items))
         OR EXISTS(SELECT 1 FROM json_each(v.contradicting_evidence_ids_json) WHERE value IN (SELECT evidence_item_id FROM changed_items)))),
    current_episodes AS (SELECT e.episode_id FROM observation_episodes e
      JOIN computation c ON c.user_id=e.user_id AND c.execution_mode=e.execution_mode AND c.input_generation=e.input_generation
      WHERE e.state IN ('OPEN','UPDATING','ESCALATED','EXPLAINED','STABILIZING') AND e.expires_at>(SELECT at FROM scope)
        AND e.content_state='PRESENT' AND e.invalidated_at IS NULL AND
        (EXISTS(SELECT 1 FROM direct WHERE artifact_type='observation_episodes' AND artifact_id=e.privacy_artifact_id AND relationship='INPUT_GENERATION:'||c.input_generation)
         OR e.latest_evidence_item_id IN (SELECT evidence_item_id FROM changed_items)
         OR e.explanation_evidence_item_id IN (SELECT evidence_item_id FROM changed_items)))
    SELECT CASE WHEN EXISTS(SELECT 1 FROM direct) THEN (SELECT count(*) FROM current_insights)+(SELECT count(*) FROM current_episodes) ELSE 0 END affected`,
    args:[userId,priorArtifactId,at]})).rows[0].affected;
  // A previously lagging mode must keep its own outstanding source fence.
  // SHADOW uses a single generation and the existing signed producer/queue.
  // Do not edit results in place or create a job for a historical-only match.
  await client.execute({sql:`UPDATE phase4_computation_state SET source_generation_seen=?,revision=revision+1,updated_at=?
    WHERE user_id=? AND source_generation_seen=?`,args:[generation,at,userId,generation-1]});
  if(consumers){
    const mode=(await client.execute({sql:`UPDATE phase4_computation_state SET input_generation=input_generation+1
      WHERE user_id=? AND execution_mode='SHADOW' RETURNING input_generation`,args:[userId]})).rows[0];
    await createPhase4QueueStore(core).markFull(userId,'SHADOW',mode.input_generation,state.purge_generation,'SOURCE_CORRECTED');
  }
  return {legacyInvalidated:Number(explicit.rowsAffected)+affected,shadowInvalidated:consumers};
}
