import {createStage7Runtime,stage7Configuration} from './stage7Runtime.js';

// Called after authenticating and claiming a natural SYNC and before its
// durable work starts. The journal ledger owns its independent transactions.
export async function recoverScheduledJournalCorrections({db,keys,env,environment,admission,now,scheduledAt,createRuntime=createStage7Runtime}){
  const config=stage7Configuration(environment);
  if(!config.automatic)return;
  const fixed=config.dynamic?'':` AND p.user_id IN (${config.userIds.map(()=>'?').join(',')})`;
  const candidates=await db.raw.execute({sql:`SELECT p.user_id FROM phase4_user_state p
    WHERE p.pending_purge_count>0 ${fixed} AND EXISTS(SELECT 1 FROM health_plaintext_purges h
      WHERE h.user_id=p.user_id AND h.state IN ('ADMITTED','DB_REDACTED','CACHE_CONFIRMED')
        AND h.operation_kind IN ('CORRECTION','DELETION') AND h.target_source_type='JOURNAL_FACT' AND h.source_update_id IS NULL)
    ORDER BY p.user_id`,args:config.dynamic?[]:config.userIds});
  if(!candidates.rows.length)return;
  const runtime=await createRuntime({db,keys,env,environment,admission,now});
  for(const row of candidates.rows){
    try{
      const user=await db.getUser(row.user_id);
      if(user?.status!=='ACTIVE'||(await db.getOnboarding(user.id))?.state!=='READY')continue;
      const chatId=await db.getActiveChatIdForUser(user.id,{expectedLifecycleGeneration:user.lifecycleGeneration});
      if(chatId)await runtime.recoverCorrection({user,chatId,scheduledAt});
    }catch{
      // Other members may still sync. Their normal runtime, data and privacy
      // checks still run, including if this recovery raced a lifecycle change.
      console.warn(JSON.stringify({event:'journal_correction_recovery_unavailable'}));
    }
  }
}
