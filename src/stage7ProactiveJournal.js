import {localMidnightUtc,addDays} from './time.js';
import {TOPICS} from './stage7Registry.js';
import {dailyBatch} from './stage7DailyBatch.js';
import {DAILY_QUESTION_COUNT} from './questionEngine.js';

export const DAILY_ANOMALY_CANDIDATE='daily_journal_anomaly_candidate';
export function isProactiveJournalDelivery(row){
 try{return JSON.parse(row?.schedule_json??'null')?.source==='legacy-proactive-journal-v1';}catch{return false;}
}

/** The observation supplies an existing, dated topic, never a second message.
 * Restrict the lookup to the indexed local delivery day after consent checks. */
export async function dailyAnomalyCandidate({db,actor,healthDay,targetDate}){
 const timezone=actor.state.timezone;
 const row=(await db.raw.execute({sql:`SELECT privacy_artifact_id, json_extract(reason_json,'$.question_category') category
  FROM proactive_events e WHERE user_id=? AND created_at>=? AND created_at<? AND health_date=? AND lifecycle_generation=?
   AND decision='LOG_ONLY' AND content_state='PRESENT' AND source_linkage_state='COMPLETE' AND health_content_redacted_at IS NULL
   AND sent_at IS NULL AND outcome IS NULL AND pending_question_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM proactive_agent_state p WHERE p.user_id=e.user_id AND p.enabled=0)
   AND json_valid(reason_json) AND json_extract(reason_json,'$.reason')=? AND json_extract(reason_json,'$.question_target_date')=?
  ORDER BY created_at DESC,id DESC LIMIT 1`,args:[actor.control.userId,localMidnightUtc(healthDay,timezone).toISOString(),
  localMidnightUtc(addDays(healthDay,1),timezone).toISOString(),healthDay,actor.state.lifecycle_generation,DAILY_ANOMALY_CANDIDATE,targetDate]})).rows[0];
 return row&&TOPICS.includes(row.category)&&!['stress','sickness'].includes(row.category)?row:null;
}

export async function dailyJournalCanSend({db,row,interaction,actor}){
 const batch=dailyBatch(interaction);
 if(isProactiveJournalDelivery(row)||!Array.isArray(batch?.ids)||batch.ids.length!==DAILY_QUESTION_COUNT)return false;
 return !JSON.parse(row.schedule_json??'null')?.anomalyCandidate||await db.isProactiveEnabled(actor.control.userId);
}
