import {isJournalCallback} from './stage7Cards.js';
import {canResumeDirectAnswer,dailyBatch} from './stage7DailyBatch.js';
import {assertStage7Enrollment} from './stage7Enrollment.js';
import {deleteFailureReason} from './telegramDeleteDiagnostics.js';
import {log} from './logger.js';

const HOUR = 60 * 60 * 1000;
export const DAILY_CARD_TTL_MS = 3 * HOUR;
const CLAIM_MS = 2 * 60 * 1000;
export const STAGE7_CLOSED_CALLBACK = Symbol('closed daily journal callback');

// A replay may arrive after its short-lived callback token has been pruned.
// The private chat and its bot message id still identify the closed card.
export async function isClosedDailyCallback(core, actor, callback) {
  if (!isJournalCallback(callback?.data) || !Number.isSafeInteger(callback.message?.message_id) ||
      callback.message.message_id<1 || callback.from?.is_bot || String(callback.from?.id)!==actor.chat ||
      callback.message.chat?.type!=='private' || String(callback.message.chat.id)!==actor.chat) return false;
  return Boolean((await core.client.execute({sql: `SELECT 1 FROM journal_prompt_deliveries d
    JOIN quick_action_interactions p ON p.user_id=d.user_id AND p.interaction_id=d.interaction_id
    WHERE d.user_id=? AND d.chat_id=? AND d.message_id=? AND d.lifecycle_generation=? AND d.auth_generation=?
      AND d.kind='DAILY' AND d.state='DELIVERED' AND d.content_state='PRESENT'
      AND p.state='EXPIRED' AND p.content_state='PRESENT' AND json_type(p.diagnostics_json,'$.dailyExpiry')='object' LIMIT 1`,
  args:[actor.control.userId,actor.chat,String(callback.message.message_id),actor.state.lifecycle_generation,actor.state.auth_generation]})).rows.length);
}

// Keep the durable DELIVERED receipt and day_key intact. Closing the interaction
// and acquiring a deletion lease commit together, before any Telegram request.
export function createStage7DailyExpiry({core,db,companion}) {
  const {client,transaction} = core;
  const {interactions} = companion;
  const claims = new WeakSet();
  // Only one permanent non-null day_key root per subject/day. Child answers,
  // coach/weekly deliveries and earlier failed attempts need no lookup.
  const delivered = `FROM quick_action_interactions p
    CROSS JOIN journal_prompt_deliveries d ON d.user_id=p.user_id AND d.semantic_key=p.semantic_key AND d.interaction_id=p.interaction_id
    CROSS JOIN journal_delivery_attempts a ON a.user_id=d.user_id AND a.delivery_id=d.delivery_id AND a.attempt_number=d.attempt_count
    WHERE p.user_id=? AND d.chat_id=? AND d.lifecycle_generation=? AND d.auth_generation=?
      AND d.kind='DAILY' AND d.state='DELIVERED' AND d.content_state='PRESENT' AND d.message_id IS NOT NULL
      AND p.day_key>'' AND p.content_state='PRESENT'
      AND d.source_linkage_state='COMPLETE' AND p.source_linkage_state='COMPLETE'
      AND d.health_content_redacted_at IS NULL AND p.health_content_redacted_at IS NULL
      AND p.lifecycle_generation=d.lifecycle_generation AND p.auth_generation=d.auth_generation AND p.chat_id=d.chat_id
      AND (p.message_id IS NULL OR p.message_id=d.message_id)
      AND json_type(p.diagnostics_json,'$.dailyBatch')='object'
      AND a.state='DELIVERED' AND a.settled_at IS NOT NULL AND a.message_id=d.message_id`;
  const identity = actor => [actor.control.userId,actor.chat,actor.state.lifecycle_generation,actor.state.auth_generation];
  async function updateExpiry(actor,parent,state,expiry) {
    const diagnostics=JSON.parse(parent.diagnostics_json);
    return interactions.update(actor,parent,{state,diagnostics_json:JSON.stringify({...diagnostics,dailyExpiry:expiry})});
  }
  async function next(actor,cutoff) {
    return (await client.execute({sql:`SELECT d.delivery_id, d.message_id AS bound_message, p.interaction_id ${delivered}
      AND a.settled_at<=? AND (p.state IN ('ISSUED','SKIPPED') OR (p.state='EXPIRED'
        AND json_extract(p.diagnostics_json,'$.dailyExpiry.status')='CLAIMED'
        AND json_extract(p.diagnostics_json,'$.dailyExpiry.retryAt')<=?))
      ORDER BY a.settled_at LIMIT 1`,args:[...identity(actor),cutoff,core.timestamp()]})).rows[0];
  }
  async function claim(actor,cutoff,due) {
    await core.assertControl(actor.control);
    const current=await next(actor,cutoff);
    if(!current||current.interaction_id!==due.interaction_id)return {changed:true};
    const parent=await interactions.read(actor.control.userId,due.interaction_id);
    const batch=dailyBatch(parent);
    if(batch?.version!==1||!Array.isArray(batch.ids)||!batch.ids.length||batch.ids.length>3||new Set(batch.ids).size!==batch.ids.length)
      throw Error('STAGE7_BATCH_FENCED');
    const newlyClosed=parent.state!=='EXPIRED';
    if(newlyClosed){
      const ids=batch.ids.map(()=>'?').join(',');
      const selection=`FROM quick_action_interactions WHERE user_id=? AND chat_id=? AND lifecycle_generation=? AND auth_generation=?
        AND (message_id=? OR message_id IS NULL) AND interaction_id IN (${ids})`;
      const args=[...identity(actor),due.bound_message,...batch.ids];
      const children=(await client.execute({sql:`SELECT * ${selection} AND content_state='PRESENT'
        AND source_linkage_state='COMPLETE' AND health_content_redacted_at IS NULL`,args})).rows;
      if(children.some(child=>JSON.parse(child.diagnostics_json??'null')?.dailyBatchParent!==parent.interaction_id))
        throw Error('STAGE7_BATCH_FENCED');
      // A fact can be independently erased, including its answer interaction.
      // Count authenticated tombstones without fetching their former answer or changing them.
      if(children.length<batch.ids.length){
        const removed=(await client.execute({sql:`SELECT count(*) AS n ${selection} AND state='UNDONE' AND content_state='REDACTED'
          AND source_linkage_state='DISCONNECTED' AND health_content_redacted_at IS NOT NULL AND content_digest_salt IS NULL`,args})).rows[0].n;
        if(children.length+removed!==batch.ids.length)throw Error('STAGE7_BATCH_FENCED');
      }
      if(children.some(row=>canResumeDirectAnswer(actor,row,parent,core.timestamp())))return {recover:true};
      const answered=row=>Boolean(row.logical_fact_id)||['COMPLETED','NOT_SURE','SKIPPED'].includes(row.state)||
        ['NOT_SURE','SKIPPED'].includes(JSON.parse(row.diagnostics_json).editReturnState);
      const missing=children.filter(row=>!answered(row));
      for(const row of children){
        if(!answered(row)){
          await interactions.update(actor,row,{state:'EXPIRED',selected_choice:null,
            diagnostics_json:JSON.stringify({...JSON.parse(row.diagnostics_json),unanswered:true})});
        }else if(!['COMPLETED','NOT_SURE','SKIPPED'].includes(row.state)){
          const state=row.logical_fact_id?'COMPLETED':JSON.parse(row.diagnostics_json).editReturnState;
          await interactions.update(actor,row,{state});
        }
      }
      if(missing.length===0&&children.length===batch.ids.length){
        await interactions.update(actor,parent,{state:'COMPLETED',diagnostics_json:JSON.stringify({
          ...JSON.parse(parent.diagnostics_json),dailyBatch:{...batch,index:batch.ids.length,focus:null}})});
        return {completed:true};
      }
    }
    const id=core.newId(),retryAt=new Date(core.now().getTime()+CLAIM_MS).toISOString();
    await updateExpiry(actor,parent,'EXPIRED',{status:'CLAIMED',claimId:id,retryAt});
    const authority=Object.freeze({actor,userId:actor.control.userId,chatId:actor.chat,deliveryId:due.delivery_id,
      interactionId:parent.interaction_id,messageId:due.bound_message,claimId:id});
    claims.add(authority);
    return {authority,newlyClosed};
  }
  async function authorizeDelete(authority){
    if(!claims.has(authority))return false;
    return transaction(async()=>{
      const actor=await interactions.authenticate({user:authority.actor.user,chatId:authority.chatId,initializeProfile:false});
      if(actor.profileRevision!==authority.actor.profileRevision||actor.state.timezone!==authority.actor.state.timezone)return false;
      const row=(await client.execute({sql:`SELECT d.schedule_json ${delivered}
        AND d.delivery_id=? AND p.interaction_id=? AND d.message_id=? AND p.state='EXPIRED'
        AND json_extract(p.diagnostics_json,'$.dailyExpiry.claimId')=?
        AND json_extract(p.diagnostics_json,'$.dailyExpiry.retryAt')>?`,
      args:[...identity(actor),authority.deliveryId,authority.interactionId,authority.messageId,authority.claimId,core.timestamp()]})).rows[0];
      if(!row)return false;
      await assertStage7Enrollment({core,db,actor,row});
      return true;
    });
  }
  async function sweep({user,chatId,actor:authenticated},deleteMessage){
    const result={closed:0,deleted:0,failed:0};
    const actor=authenticated??await interactions.authenticate({user,chatId,initializeProfile:false});
    const cutoff=new Date(core.now().getTime()-DAILY_CARD_TTL_MS).toISOString();
    for(let i=0;i<4;i++){
      const due=await next(actor,cutoff);
      if(!due)break;
      const item=await transaction(()=>claim(actor,cutoff,due));
      if(item.changed)continue;
      if(item.recover){await companion.resumePending({user,chatId});continue;}
      if(item.completed)continue;
      const {authority,newlyClosed}=item;
      if(newlyClosed)result.closed++;
      let failureReason;
      try{await deleteMessage(authority);}catch(error){failureReason=deleteFailureReason(error);}
      const settled=await transaction(async()=>{
        await core.assertControl(actor.control);
        const parent=await interactions.read(authority.userId,authority.interactionId);
        if(JSON.parse(parent?.diagnostics_json??'null')?.dailyExpiry?.claimId!==authority.claimId)return;
        await updateExpiry(actor,parent,'EXPIRED',failureReason?{status:'FAILED',reason:failureReason}:{status:'DELETED'});
        result[failureReason?'failed':'deleted']++;
        return true;
      });
      if(settled&&failureReason)log.warn('journal_daily_batch_delete_failed',{reason:failureReason});
    }
    return result;
  }
  return {sweep,authorizeDelete};
}
