import {settingsKey} from './bot/settings.js';
import {QUESTION_WINDOW_MS} from './phase4SlotStore.js';
import {DAILY_CARD_TTL_MS} from './stage7DailyExpiry.js';

// Stage 7 observes the existing participant's slot. Only its owner can settle
// it. Allow for one full ambiguity window after an interrupted send deadline.
export async function activeQuestionLane(core,uid){
 const now=core.now().getTime(),at=new Date(now).toISOString(),previousWindow=new Date(now-QUESTION_WINDOW_MS).toISOString();
 return Boolean((await core.client.execute({sql:`SELECT 1 FROM pending_questions WHERE user_id=? AND status='OPEN' AND expires_at>?
  UNION ALL SELECT 1 FROM phase4_question_interaction_slots WHERE user_id=? AND (
   (state='RESERVED' AND reserved_at>?) OR (state='DELIVERY_STARTED' AND answer_deadline>?) OR
   (state IN ('AMBIGUOUS_WAIT','AWAITING_ANSWER') AND answer_deadline>?)) LIMIT 1`,
 args:[uid,at,uid,previousWindow,previousWindow,at]})).rows.length);
}

export async function companionEngagementBusy({core,db,actor,excludeInteractionId=null,includeConversation=true}){
 const uid=actor.control.userId,at=core.timestamp();
 const cutoff=new Date(core.now().getTime()-DAILY_CARD_TTL_MS).toISOString();
 if(await activeQuestionLane(core,uid))return true;
 const occupied=(await core.client.execute({sql:`SELECT 1 FROM quick_action_interactions q WHERE user_id=? AND interaction_id IS NOT ? AND kind IN ('DAILY','QUICK')
 AND q.lifecycle_generation=? AND q.auth_generation=?
 AND (q.kind='QUICK' OR q.created_at>? OR EXISTS (
   SELECT 1 FROM journal_prompt_deliveries d WHERE d.user_id=q.user_id
     AND d.semantic_key=COALESCE((SELECT p.semantic_key FROM quick_action_interactions p WHERE p.user_id=q.user_id
       AND p.interaction_id=json_extract(q.diagnostics_json,'$.dailyBatchParent')),q.semantic_key)
     AND d.state IN ('DELIVERED','DELIVERY_STARTED','AMBIGUOUS') AND d.updated_at>?))
 AND (json_extract(q.diagnostics_json,'$.dailyBatchParent') IS NULL OR json_extract(q.diagnostics_json,'$.dailyBatchParent') IS NOT ?)
 AND (json_extract(q.diagnostics_json,'$.dailyBatchParent') IS NULL OR EXISTS(SELECT 1 FROM quick_action_interactions parent WHERE parent.user_id=q.user_id AND parent.interaction_id=json_extract(q.diagnostics_json,'$.dailyBatchParent') AND parent.content_state='PRESENT' AND parent.state IN ('ISSUED','COMPLETED') AND parent.expires_at>?))
 AND NOT EXISTS(SELECT 1 FROM journal_prompt_deliveries d WHERE d.user_id=q.user_id AND d.interaction_id=json_extract(q.diagnostics_json,'$.dailyBatchParent') AND d.state='SUPPRESSED')
 AND NOT EXISTS(SELECT 1 FROM journal_prompt_deliveries d WHERE d.user_id=q.user_id AND d.interaction_id=q.interaction_id AND d.state='SUPPRESSED')
 AND state IN ('ISSUED','AWAITING_DETAIL','CONFIRM','EDITING','NOTE') AND expires_at>? AND content_state='PRESENT' LIMIT 1`,
 args:[uid,excludeInteractionId,actor.state.lifecycle_generation,actor.state.auth_generation,
   cutoff,cutoff,excludeInteractionId,at,at]})).rows.length;
 if(occupied)return true;
 if(!includeConversation)return false;
 const lane=(await core.client.execute({sql:'SELECT 1 FROM resource_locks WHERE name=? AND expires_at>? LIMIT 1',args:[`telegram_lane:tg:${actor.chat}`,at]})).rows.length;
 if(lane)return true;
 const raw=await db.getState(settingsKey(uid));let input;try{input=JSON.parse(raw);}catch{}
 return Boolean(input&&input.uid===uid&&input.lifecycle===actor.state.lifecycle_generation&&input.expiresAt>core.now().getTime()&&['name_edit','name_confirm','language_confirm'].includes(input.mode));
}
