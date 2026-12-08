import {createPhase4Redactor} from './phase4Redaction.js';
import {fail,readableRow} from './phase4Core.js';
import {isScopedJournalCommit} from './journalCorrectionTransaction.js';

/** A missing answer has no journal fact. Only the interaction, its editable
 * copies, and queued weekly cards that still quote it need invalidation. */
export function createStage7InteractionPrivacy(core){
 const redactor=createPhase4Redactor(core);
 async function retract(control,row){
  return core.transaction(async()=>{
   const state=await core.assertControl(control),uid=control.userId;
   if(row.user_id!==uid||state.pending_purge_count!==0)fail('STAGE7_PRIVACY_FENCED');
   const args=[uid,row.interaction_id];
   const copies=(await core.client.execute({sql:`SELECT interaction_id,privacy_artifact_id FROM quick_action_interactions
     WHERE user_id=? AND execution_mode='SHADOW' AND content_state='PRESENT' AND logical_fact_id IS NULL
       AND (interaction_id=? OR json_extract(diagnostics_json,'$.retractInteractionId')=?
        OR json_extract(diagnostics_json,'$.answerAnchor.id')=?) LIMIT 1001`,args:[...args,row.interaction_id,row.interaction_id]})).rows;
   if(copies.length>1000||!copies.some(c=>c.interaction_id===row.interaction_id&&c.privacy_artifact_id===row.privacy_artifact_id))fail('STAGE7_COPY_POLICY_REQUIRED');
   const nodes=copies.map(copy=>({mode:'SHADOW',type:'quick_action_interactions',id:copy.privacy_artifact_id}));
   // Keep historical dependency edges and sent receipts. A pending weekly
   // card can be suppressed without modifying its Telegram operations.
   const weekly=(await core.client.execute({sql:`SELECT DISTINCT d.privacy_artifact_id FROM journal_prompt_deliveries d
     JOIN phase4_source_links l ON l.user_id=d.user_id AND l.artifact_type='journal_prompt_deliveries'
       AND l.artifact_execution_mode=d.execution_mode AND l.artifact_id=d.privacy_artifact_id
     JOIN quick_action_interactions q ON q.user_id=l.user_id AND q.privacy_artifact_id=l.source_id AND q.execution_mode=l.source_execution_mode
     WHERE q.user_id=? AND l.source_type='quick_action_interactions' AND l.unlinked_at IS NULL
       AND q.logical_fact_id IS NULL AND (q.interaction_id=? OR json_extract(q.diagnostics_json,'$.retractInteractionId')=?
         OR json_extract(q.diagnostics_json,'$.answerAnchor.id')=?)
       AND d.kind='WEEKLY' AND d.state IN ('PROPOSED','FAILED_DEFINITE') AND d.content_state='PRESENT' LIMIT 1001`,
     args:[...args,row.interaction_id,row.interaction_id]})).rows;
   if(weekly.length+copies.length>1000)fail('STAGE7_COPY_POLICY_REQUIRED');
   for(const d of weekly)nodes.push({mode:'SHADOW',type:'journal_prompt_deliveries',id:d.privacy_artifact_id});
   for(const node of nodes){
    const result=await redactor.apply(uid,node,{operation_kind:'CORRECTION',purge_generation:state.purge_generation,target_source_type:'INTERACTION',target_source_id:row.interaction_id});
    await redactor.verify(uid,node,result);
   }
   await core.assertControl(control);
  });
 }
 // T2 may release only one of several tenant fences. The signed, committed
 // command authorizes discarding its own obsolete staging row and nothing else.
 async function retireSettledMissing(control,interactionId,purgeId){
  if(!core.processing.active())fail('STAGE7_PRIVACY_FENCED');
  const uid=control.userId,state=await core.assertControl(control);
  const row=(await core.client.execute({sql:'SELECT * FROM quick_action_interactions WHERE user_id=? AND interaction_id=?',args:[uid,interactionId]})).rows[0];
  const intent=JSON.parse(row?.diagnostics_json??'null')?.missingCorrection;
  if(!readableRow(row)||row.state!=='CONFIRM'||row.logical_fact_id!==null||!row.correction_key||
    !['NOT_SURE','SKIPPED'].includes(intent?.choice)||row.selected_choice!==intent.choice||
    (row.lifecycle_generation===state.lifecycle_generation&&row.auth_generation===state.auth_generation))fail('STAGE7_PRIVACY_FENCED');
  const key=core.keys.lookup(['purge-command-v1',uid,'stage7-undo:'+row.correction_key]);
  const purge=(await core.client.execute({sql:`SELECT * FROM health_plaintext_purges WHERE user_id=? AND purge_id=?
    AND deletion_or_correction_idempotency_key=? AND state='COMPLETE' AND operation_kind='DELETION'
    AND target_source_type='JOURNAL_FACT' AND target_source_id=? AND source_update_id IS NULL`,args:[uid,purgeId,key,intent.logicalFactId]})).rows[0];
  if(!purge||!await isScopedJournalCommit(core,purge))fail('STAGE7_PRIVACY_FENCED');
  const node={type:'quick_action_interactions',mode:'SHADOW',id:row.privacy_artifact_id};
  const result=await redactor.apply(uid,node,{...purge,operation_kind:'CORRECTION'});
  await redactor.verify(uid,node,result);
 }
 return {retract,retireSettledMissing};
}
