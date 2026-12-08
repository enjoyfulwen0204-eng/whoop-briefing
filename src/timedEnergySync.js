// A natural SYNC and its extras share a random request root. Continuations
// from a different slot keep their original root and cannot authorize this one.
import {energySlot} from './timedEnergySchedule.js';
import {currentDurableExecution,databaseNowMs,workStepKey} from './phase4ExecutionContext.js';
import {workStepOptions} from './phase4WorkStep.js';

const rootPattern = /^energy_(\d{13})_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function energyRequestTick(root) {
  const match = rootPattern.exec(root);
  return match ? new Date(Number(match[1])) : null;
}
export const energyMemberKey = (keys, id) => 'timed-energy:sync:' + keys.lookup(['timed-energy-member-key-v1', id]);

const controlFrom = `FROM users u JOIN user_whoop_tokens t ON t.user_id=u.id
  JOIN phase4_user_state p ON p.user_id=u.id JOIN user_onboarding o ON o.user_id=u.id`;
const controlWhere = `u.id=? AND u.status='ACTIVE' AND u.lifecycle_generation=? AND u.timezone=?
  AND p.pending_purge_count=0 AND t.auth_generation>0 AND o.state='READY'`;
const controlFields = 'u.lifecycle_generation,u.timezone,t.auth_generation,t.whoop_user_id,p.purge_generation,p.source_generation';
const identityFor = (keys, user, row) => keys.lookup(['timed-energy-member-identity-v1', user.id,
  row.lifecycle_generation, row.timezone, row.auth_generation, row.whoop_user_id, row.purge_generation]);
const grantFor = (keys, requestId, identity, sourceGeneration, receipt) =>
  keys.lookup(['timed-energy-member-result-v1', requestId, identity, sourceGeneration, receipt]);
const memberStep = 'timed-energy.member-sync-v1';
// A superseded or unreadable pointer grants nothing to an otherwise healthy member.
const receiptField = field => `CASE WHEN json_valid(s.value) THEN json_extract(s.value,'$.${field}') END`;
export function energyReceiptKey(keys, execution, id, generation) {
  const work = keys.lookup(['phase4-logical-work-v1', memberStep, [id,generation]]);
  return workStepKey({keys,claim:{identity:execution.identity_digest,scopeKey:execution.scope_key}}, ['named',work]);
}

// The normal member SYNC earns its own durable receipt. Its marker and receipt
// commit in one owner-fenced transaction, before other members need to settle.
// One control key per user is overwritten. Account erasure owns both records.
export function withEnergyMemberSync({request, keys, runUser}) {
  const root = request.requestId.replace(/^p4s1_/, '').replace(/_sync$/, '');
  const tick = energyRequestTick(root);
  if (!tick || request.phase !== 'SYNC' || request.triggerSource !== 'cloudflare'
      || ![root+'_sync', 'p4s1_'+root+'_sync'].includes(request.requestId)) return runUser;
  return async options => {
    const {db, user, now} = options;
    if (!energySlot(tick, now, user.timezone)) return runUser(options);
    const read = async () => (await db.raw.execute({sql:`SELECT ${controlFields} ${controlFrom} WHERE ${controlWhere}`,
      args:[user.id, user.lifecycleGeneration, user.timezone]})).rows[0];
    // An optional status read must never prevent this member's actual SYNC.
    const before = await read().catch(() => null);
    const result = await runUser(options);
    // runBriefing treats an unfinished due reconciliation or a failed due
    // check as this member's failure, even if WHOOP's basic sync succeeded.
    if ((result.reconciliation?.due && result.reconciliation.complete !== true)
        || result.errors?.some(error => error.stage === 'fast_reconciliation_due')) return result;
    if (!before || result.deferred || (result.skipped && result.skipped !== 'nothing_due')
        || result.sync?.complete !== true || !['COMPLETE_SUCCESS','NO_NEW_DATA_SUCCESS'].includes(result.sync.outcome)) return result;
    const execution = currentDurableExecution();
    const claim = execution?.claim;
    if (!claim || claim.request.requestId !== request.requestId || execution.receipts === false) return result;
    const receiptOptions = workStepOptions(memberStep,[user.id,claim.generation],{discardResult:true});
    const receipt = workStepKey(execution,['named',receiptOptions.workStep]);
    await db.transaction(async () => {
      const after = await read();
      if (!after || identityFor(keys,user,before) !== identityFor(keys,user,after)) return;
      const grant = grantFor(keys,request.requestId,identityFor(keys,user,after),after.source_generation,receipt);
      await db.raw.execute({sql:`INSERT INTO telegram_state(key,value,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        args:[energyMemberKey(keys,user.id),JSON.stringify({receipt,grant}),new Date().toISOString()]});
    },receiptOptions);
    return result;
  };
}

export async function memberSyncReady({db,keys,user,request,now}) {
  const tick = energyRequestTick(request.requestId);
  if (!tick || !energySlot(tick,now(),user.timezone)) return false;
  const {rows} = await db.raw.execute({
    sql:`SELECT ${controlFields},e.execution_id,e.identity_digest,e.scope_key,e.generation,r.receipt_key,
      ${receiptField('grant')} AS grant_value
      ${controlFrom} JOIN telegram_state s ON s.key=?
      JOIN phase4_executions e ON e.execution_id IN (?,?)
      JOIN phase4_execution_work_receipts r ON r.receipt_key=${receiptField('receipt')}
      AND r.execution_id=e.execution_id AND r.request_digest=e.identity_digest AND r.scope_key=e.scope_key
      AND r.step_key=r.receipt_key AND r.generation=e.generation
      WHERE ${controlWhere} AND e.phase='SYNC' AND e.trigger_source='cloudflare'
      AND e.release_sha=? AND e.config_proof=? AND e.execution_mode=?
      AND ((e.state IN ('FINALIZED_SUCCESS','FINALIZED_FAILURE') AND e.finalized_at<=${databaseNowMs}
        AND r.committed_at<=e.finalized_at
        AND json_extract(e.result_json,'$.outcome') IN ('COMPLETE_SUCCESS','NO_NEW_DATA_SUCCESS','INTENTIONALLY_INAPPLICABLE','PARTIAL','REQUIRED_RESOURCE_FAILED','AUTH_FAILED'))
        OR (e.state='ESTABLISHED' AND e.abort_outcome='TIMEOUT' AND e.lease_until<=${databaseNowMs}
          AND e.deadline_at<=${databaseNowMs} AND e.observed_outcome<>'COMMIT_INDETERMINATE'))
      AND e.created_at>=? AND e.created_at>=${databaseNowMs}-3600000`,
    args:[energyMemberKey(keys,user.id),request.requestId+'_sync','p4s1_'+request.requestId+'_sync',
      user.id,user.lifecycleGeneration,user.timezone,request.releaseSha,request.configProof,request.executionMode,
      Math.floor(+tick/60000)*60000],
  });
  if (rows.length !== 1) return false;
  const row = rows[0];
  const receipt = energyReceiptKey(keys,row,user.id,row.generation);
  return row.receipt_key === receipt && row.grant_value === grantFor(keys,row.execution_id,
    identityFor(keys,user,row),row.source_generation,receipt);
}
