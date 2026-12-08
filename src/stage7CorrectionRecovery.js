import {isScopedJournalCommit} from './journalCorrectionTransaction.js';
import {readableRow} from './phase4Core.js';

const MAX_FAILURES = 3;
const failureSteps = new Set(['JOURNAL_INTENT_FAILED','JOURNAL_ASSERTION_FAILED','JOURNAL_OLD_ANSWER_FAILED',
  'JOURNAL_ANSWER_COPY_FAILED','JOURNAL_REPLACEMENT_COMMIT_FAILED','JOURNAL_INVALIDATION_FAILED',
  'JOURNAL_RECEIPT_FAILED','JOURNAL_VERIFY_FAILED','JOURNAL_LEGACY_REBUILD_UNAVAILABLE','JOURNAL_SHADOW_REBUILD_UNAVAILABLE']);
// The shortest natural scheduler interval is ten minutes. A takeover may
// recover a crashed process only on a later slot, after its claim expires.
const LEASE_MS = 240_000;

function report(status, failures, step) {
  try { console.info(JSON.stringify({event:'journal_correction_recovery',status,failures,...(failureSteps.has(step)?{step}:{})})); } catch { /* telemetry only */ }
}
export function journalCronSlot(now) {
  const date=new Date(now);
  const minute=date.getUTCMinutes();
  if(date.getUTCHours()<4) date.setUTCMinutes(minute-minute%10,0,0);
  else {
    if(minute<10) date.setUTCHours(date.getUTCHours()-1);
    date.setUTCMinutes(date.getUTCHours()===3?50:10,0,0);
  }
  return date.getTime();
}

/** Resumes one already accepted Stage 7 correction. Neither the replacement
 * nor its destination can be supplied by a scheduled request. Other privacy
 * commands keep their original controllers, including inbound lease checks. */
export function createStage7CorrectionRecovery({core,stores,companion,completeFact,settleMissing,interactionPrivacy}) {
  const {client,transaction,keys}=core;

  async function updateClaim(row, claim) {
    const changed=await client.execute({
      sql:`UPDATE quick_action_interactions SET diagnostics_json=json_set(COALESCE(diagnostics_json,'{}'),'$.correctionRecovery',json(?))
           WHERE user_id=? AND interaction_id=? AND revision=? AND correction_key=? AND state IN ('CONFIRM','EDITING') AND content_state='PRESENT'`,
      args:[JSON.stringify(claim),row.user_id,row.interaction_id,row.revision,row.correction_key],
    });
    if(changed.rowsAffected!==1) throw Object.assign(Error('STAGE7_CAS_LOST'),{code:'STAGE7_CAS_LOST'});
  }

  async function reserve(actor,slot,expectedPurgeId) {
    const state=await core.assertControl(actor.control);
    if(!state.pending_purge_count) return {status:'NO_PENDING'};
    const uid=actor.control.userId;
    // Jobs must be processed in generation order. A journal worker cannot
    // skip over an earlier purge owned by a different controller.
    const purge=(await client.execute({sql:`SELECT user_id,purge_id,purge_generation,state,operation_kind,target_source_type,
      target_source_id,deletion_or_correction_idempotency_key,source_update_id,last_error_code,updated_at
      FROM health_plaintext_purges WHERE user_id=? AND state IN ('ADMITTED','DB_REDACTED','CACHE_CONFIRMED')
      ORDER BY purge_generation LIMIT 1`,args:[uid]})).rows[0];
    if(!purge||!['CORRECTION','DELETION'].includes(purge.operation_kind)||purge.target_source_type!=='JOURNAL_FACT'||purge.source_update_id!==null) return {status:'NOT_OWNED'};

    if(expectedPurgeId!==undefined&&(purge.purge_id!==expectedPurgeId||state.pending_purge_count!==1)) return {status:'NOT_OWNED'};

    // The signed correction receipt uniquely identifies its owner. Do not
    // replay a callback, re-admit the intent or guess a replacement.
    const correcting=purge.operation_kind==='CORRECTION';
    const predicate=correcting?'logical_fact_id=?':"logical_fact_id IS NULL AND json_extract(diagnostics_json,'$.missingCorrection.logicalFactId')=?";
    const command=correcting?'stage7-correct':'stage7-undo';
    const candidates=(await client.execute({sql:`SELECT * FROM quick_action_interactions
      WHERE user_id=? AND ${predicate} AND state='CONFIRM' AND content_state='PRESENT' AND correction_key IS NOT NULL
      AND ((chat_id=? AND lifecycle_generation=? AND auth_generation=?)
        OR (?=1 AND (lifecycle_generation<>? OR auth_generation<>?))) LIMIT 21`,
      args:[uid,purge.target_source_id,actor.chat,state.lifecycle_generation,state.auth_generation,
        correcting?0:1,state.lifecycle_generation,state.auth_generation]})).rows;
    if(candidates.length>20) return {status:'NOT_OWNED'};
    const matches=candidates.filter(row=>readableRow(row)&&
      keys.lookup(['purge-command-v1',uid,`${command}:${row.correction_key}`])===purge.deletion_or_correction_idempotency_key);
    let row=matches[0],standalone=false;
    if(matches.length>1)return {status:'NOT_OWNED'};
    if(!row&&!correcting){
      // Standalone Retract predates the independently staged missing answer.
      // Its old edit retains an opaque command binding after T1 scrubs it.
      const edits=(await client.execute({sql:`SELECT * FROM quick_action_interactions
        WHERE user_id=? AND logical_fact_id=? AND correction_key IS NOT NULL AND state IN ('EDITING','UNDONE')
          AND (chat_id=? OR lifecycle_generation<>? OR auth_generation<>?) LIMIT 21`,
        args:[uid,purge.target_source_id,actor.chat,state.lifecycle_generation,state.auth_generation]})).rows;
      if(edits.length>20)return {status:'NOT_OWNED'};
      const owners=edits.filter(edit=>keys.lookup(['purge-command-v1',uid,'stage7-undo:'+edit.correction_key])===purge.deletion_or_correction_idempotency_key);
      if(owners.length!==1)return {status:'NOT_OWNED'};
      [row]=owners;standalone=true;
      if(purge.state!=='ADMITTED'){
        if(row.state!=='UNDONE'||row.content_state!=='REDACTED')return {status:'NOT_OWNED'};
      }else if(!readableRow(row)||row.state!=='EDITING')return {status:'NOT_OWNED'};
    }
    if(!row)return {status:'NOT_OWNED'};
    if(purge.state!=='ADMITTED'){
      if(!await isScopedJournalCommit(core,purge)){
        // A legacy T1 may have already touched unrelated history. Leave its
        // T2 fence in place. Never describe this case as a scoped success.
        const status='LEGACY_REDACTION_REQUIRES_REVIEW';
        const changed=await client.execute({sql:`UPDATE health_plaintext_purges SET last_error_code=?,updated_at=?
          WHERE user_id=? AND purge_id=? AND state=? AND last_error_code IS NOT ?`,
          args:[status,core.timestamp(),uid,purge.purge_id,purge.state,status]});
        return {status,notify:changed.rowsAffected===1,failures:0};
      }
      if(standalone)return {standaloneSettlement:true,purge};
    }
    const meta=JSON.parse(row.diagnostics_json??'{}')?.correctionRecovery;
    const previous=meta?.version===1&&meta.generation===purge.purge_generation?meta:null;
    if(previous?.status==='RETRY_STOPPED') return {status:'RETRY_STOPPED'};
    const now=core.now().getTime();
    if(previous && (previous.slot>=slot || previous.status==='RUNNING'&&previous.until>now)) return {status:'RETRY_LATER'};
    // Old broad-redaction failures do not exhaust the new scoped strategy.
    // Before the first claim only the most recent scoped failure is provable.
    let failures=previous?.failures??(purge.state==='ADMITTED'&&failureSteps.has(purge.last_error_code)?1:0);
    if(previous?.phase && previous.phase!==purge.state) failures=0;
    else if(previous?.status==='RUNNING') failures++; // abandoned, with no durable progress
    const claim={version:1,generation:purge.purge_generation,phase:purge.state,slot,failures};
    if(failures>=MAX_FAILURES) {
      await updateClaim(row,{...claim,status:'RETRY_STOPPED'});
      return {status:'RETRY_STOPPED',notify:true,failures};
    }
    claim.status='RUNNING';claim.token=core.newId();claim.until=now+LEASE_MS;
    await updateClaim(row,claim);
    return {purge,row,claim,standalone};
  }

  // T1 has physically scrubbed the standalone edit, including its retry
  // metadata. Only T2 (cache acknowledgement and privacy counter) remains.
  async function settleStandalone(actor,purge,slot){
    const result=await transaction(async()=>{
      const current=await stores.privacy.status(actor.control,purge.purge_id);
      if(current.state==='COMPLETE')return {status:'RECOVERED'};
      if(!await isScopedJournalCommit(core,current))return {status:'NOT_OWNED'};
      const previous=/^JOURNAL_RETRACTION_T2_([0-3])$/.exec(current.last_error_code);
      const failures=Number(previous?.[1]??0);
      if(failures>=MAX_FAILURES)return {status:'RETRY_STOPPED'};
      if(previous&&journalCronSlot(current.updated_at)>=slot)return {status:'RETRY_LATER'};
      return {purgeId:current.purge_id,failures};
    });
    if(result.status)return result;
    try{
      await stores.privacy.complete(actor.control,result.purgeId);
      return {status:'RECOVERED'};
    }catch(error){
      const waiting=error?.code==='PHASE4_CACHE_ACK_PENDING';
      const n=result.failures+(waiting?0:1),status=n>=MAX_FAILURES?'RETRY_STOPPED':waiting?'WAITING':'RETRY_LATER';
      await transaction(async()=>{
        await core.assertControl(actor.control);
        const changed=await client.execute({sql:`UPDATE health_plaintext_purges SET last_error_code=?,updated_at=?
          WHERE user_id=? AND purge_id=? AND state IN ('DB_REDACTED','CACHE_CONFIRMED')
          AND (last_error_code IS NULL OR last_error_code=?)`,args:['JOURNAL_RETRACTION_T2_'+n,core.timestamp(),
            actor.control.userId,result.purgeId,'JOURNAL_RETRACTION_T2_'+result.failures]});
        if(changed.rowsAffected)report(status,n);
      });
      return {status};
    }
  }

  async function afterFailure(actor,work,error) {
    return transaction(async()=>{
      await core.assertControl(actor.control);
      const row=await companion.interactions.read(work.row.user_id,work.row.interaction_id);
      const current=JSON.parse(row?.diagnostics_json??'{}')?.correctionRecovery;
      if(!current||current.token!==work.claim.token||current.status!=='RUNNING') return {status:'RETRY_LATER'};
      const purge=await stores.privacy.status(actor.control,work.purge.purge_id);
      const progressed=purge.state!==current.phase;
      const waiting=error?.code==='PHASE4_CACHE_ACK_PENDING'||error?.code==='PHASE4_PRIOR_PURGE_PENDING';
      const failures=progressed?0:current.failures+(waiting?0:1);
      const status=failures>=MAX_FAILURES?'RETRY_STOPPED':progressed||waiting?'WAITING':'RETRY_LATER';
      await updateClaim(row,{version:1,generation:current.generation,phase:purge.state,slot:current.slot,failures,status});
      return {status,notify:true,failures,step:purge.last_error_code};
    });
  }

  return async function recover(actor,scheduledAt=core.now(),expectedPurgeId) {
    const slot=journalCronSlot(scheduledAt);
    if(!Number.isFinite(slot)) throw Error('STAGE7_INVALID_RECOVERY_SLOT');
    const work=await transaction(()=>reserve(actor,slot,expectedPurgeId));
    if(work.status) {
      if(work.notify) report(work.status,work.failures);
      return {status:work.status};
    }
    if(work.standaloneSettlement)return settleStandalone(actor,work.purge,slot);
    try {
      await stores.privacy.redact(actor.control,work.purge.purge_id,{requireJournalCorrection:true});
      if(work.standalone)return settleStandalone(actor,work.purge,slot);
      // Atomically acknowledge the cache/DB fence and bind the corrected
      // answer. A crash between these writes may not leave an open card with
      // an unbound correction after the privacy fence has been released.
      await transaction(async()=>{
        const row=await companion.interactions.read(work.row.user_id,work.row.interaction_id);
        const current=JSON.parse(row?.diagnostics_json??'{}')?.correctionRecovery;
        if(current?.token!==work.claim.token||current.status!=='RUNNING') throw Error('STAGE7_RECOVERY_CLAIM_CHANGED');
        const state=await core.assertControl(actor.control);
        await stores.privacy.complete(actor.control,work.purge.purge_id);
        await client.execute({sql:"UPDATE quick_action_interactions SET diagnostics_json=json_remove(diagnostics_json,'$.correctionRecovery') WHERE user_id=? AND interaction_id=?",args:[row.user_id,row.interaction_id]});
        if(work.purge.operation_kind==='CORRECTION'){
          const fact=(await client.execute({sql:"SELECT revision FROM journal_events WHERE user_id=? AND logical_fact_id=? AND fact_status='ACTIVE'",args:[row.user_id,row.logical_fact_id]})).rows[0];
          if(fact?.revision!==row.fact_revision+1) throw Error('STAGE7_CORRECTION_NOT_COMMITTED');
          await completeFact(actor,row,row.logical_fact_id,fact.revision);
        }else{
          const intent=JSON.parse(row.diagnostics_json).missingCorrection;
          if(intent?.logicalFactId!==work.purge.target_source_id||!['NOT_SURE','SKIPPED'].includes(intent.choice)||row.selected_choice!==intent.choice) throw Error('STAGE7_REGISTRY_AUTHORITY_INVALID');
          // Already-accepted retractions survive a later account re-link. The
          // new generation can settle its privacy fence, never the old choice.
          if(row.lifecycle_generation!==state.lifecycle_generation||row.auth_generation!==state.auth_generation)
            await interactionPrivacy.retireSettledMissing(actor.control,row.interaction_id,work.purge.purge_id);
          else await settleMissing(actor,row,intent);
        }
      });
      report('RECOVERED',0);
      return {status:'RECOVERED'};
    } catch(error) {
      const result=await afterFailure(actor,work,error);
      if(result.notify) report(result.status,result.failures,result.step);
      return {status:result.status};
    }
  };
}
