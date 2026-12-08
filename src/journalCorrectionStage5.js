import {hasPublishedStage5Generation} from './stage5PublishedGeneration.js';

// T0 has already fenced ordinary readers and T1 has installed the new source
// generation. Check the SHADOW publication as it stood immediately before T1.
export async function hasServingJournalStage5Dependency(core,{userId,priorArtifactId,at,generation}){
  // A retained evidence run (or its historical links) alone is not a serving
  // result. Follow just the current SHADOW insight revision and episode evidence.
  // A correction-aware refresh needs the old logical rows as immutable history.
  const row=(await core.client.execute({sql:`WITH scope(uid,fact,at,previous_generation) AS (VALUES (?,?,?,?)),
    computation AS (SELECT c.* FROM phase4_computation_state c,scope s
      WHERE c.user_id=s.uid AND c.execution_mode='SHADOW' AND c.source_generation_seen=s.previous_generation
        AND c.last_completed_generation=c.input_generation),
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
      WHERE h.legacy_classification='PHASE4' AND h.status IN ('EMERGING','SUPPORTED') AND julianday(h.expires_at)>julianday((SELECT at FROM scope))
        AND h.content_state='PRESENT' AND h.invalidated_at IS NULL AND
        (EXISTS(SELECT 1 FROM direct WHERE artifact_type='health_insights' AND artifact_id=h.privacy_artifact_id AND relationship='INPUT_GENERATION:'||c.input_generation)
         OR EXISTS(SELECT 1 FROM direct WHERE artifact_type='insight_revisions' AND artifact_id=v.privacy_artifact_id)
         OR EXISTS(SELECT 1 FROM json_each(v.supporting_evidence_ids_json) WHERE value IN (SELECT evidence_item_id FROM changed_items))
         OR EXISTS(SELECT 1 FROM json_each(v.contradicting_evidence_ids_json) WHERE value IN (SELECT evidence_item_id FROM changed_items)))),
    current_episodes AS (SELECT e.episode_id FROM observation_episodes e
      JOIN computation c ON c.user_id=e.user_id AND c.execution_mode=e.execution_mode AND c.input_generation=e.input_generation
      WHERE e.state IN ('OPEN','UPDATING','ESCALATED','EXPLAINED','STABILIZING') AND julianday(e.expires_at)>julianday((SELECT at FROM scope))
        AND e.content_state='PRESENT' AND e.invalidated_at IS NULL AND
        (EXISTS(SELECT 1 FROM direct WHERE artifact_type='observation_episodes' AND artifact_id=e.privacy_artifact_id AND relationship='INPUT_GENERATION:'||c.input_generation)
         OR e.latest_evidence_item_id IN (SELECT evidence_item_id FROM changed_items)
         OR e.explanation_evidence_item_id IN (SELECT evidence_item_id FROM changed_items)))
    SELECT c.input_generation,c.last_completed_generation FROM computation c
      WHERE EXISTS(SELECT 1 FROM direct)
        AND (EXISTS(SELECT 1 FROM current_insights) OR EXISTS(SELECT 1 FROM current_episodes))`,
    args:[userId,priorArtifactId,at,generation-1]})).rows[0];
  return Boolean(row)&&hasPublishedStage5Generation(core,{userId,executionMode:'SHADOW',
    inputGeneration:row.input_generation,completedGeneration:row.last_completed_generation});
}
