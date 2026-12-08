import {fail,readableRow} from './phase4Core.js';
import {JOURNAL_REGISTRY_VERSION,registryQuestion,TOPICS} from './stage7Registry.js';
import {invalidateJournalCorrection} from './journalCorrectionAnalytics.js';

const revisionWitness='journal_answer_revision';
const scopedCopies=new Set(['journal_events','quick_action_interactions','structured_answer_events','journal_prompt_deliveries']);

function parseStored(value,code){
  try{return JSON.parse(value);}catch{fail(code);}
}

// A non-inbound explicit delete and an answer retraction used the same operation
// kind in v33. Bind new admissions to their actual command without a schema change.
export function journalIntentReceipt(core,purge,intent){
  return core.keys.lookup(['journal-control-intent-v1',intent,purge.user_id,purge.purge_id,
    purge.target_source_id,purge.deletion_or_correction_idempotency_key]);
}

async function legacyRetraction(core,purge,prior){
  if(core.schemaVersion<33||prior?.provenance_mode!=='TRUSTED_REGISTRY')return false;
  const {user_id:uid,target_source_id:factId}=purge;
  const rows=(await core.client.execute({sql:`SELECT * FROM quick_action_interactions
    WHERE user_id=? AND logical_fact_id=? AND fact_revision=? AND correction_key IS NOT NULL`,
    args:[uid,factId,prior.revision]})).rows;
  const matches=rows.filter(row=>core.keys.lookup(['purge-command-v1',uid,'stage7-undo:'+row.correction_key])===purge.deletion_or_correction_idempotency_key);
  if(!matches.length)return false;
  if(matches.length!==1)fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  const row=matches[0];
  if(!readableRow(row)||!['ISSUED','EDITING'].includes(row.state)
    ||!TOPICS.includes(row.category)||row.registry_version!==JOURNAL_REGISTRY_VERSION
    ||row.registry_id!==registryQuestion(row.category)||row.question_identity!==row.registry_id
    ||prior.registry_id!==row.registry_id||prior.health_date!==row.target_date||prior.event_at!==row.window_start
    ||prior.event_end_at!==row.window_end)fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  const missing=(await core.client.execute({sql:`SELECT * FROM quick_action_interactions WHERE user_id=?
    AND correction_key=? AND logical_fact_id IS NULL LIMIT 2`,args:[uid,row.correction_key]})).rows;
  if(missing.length){
    const next=missing[0],intent=parseStored(next.diagnostics_json,'JOURNAL_RETRACTION_INTENT_UNVERIFIED')?.missingCorrection;
    const choice=intent?.choice;
    if(missing.length!==1||intent?.logicalFactId!==factId||!readableRow(next)||next.state!=='CONFIRM'||!['SKIPPED','NOT_SURE'].includes(choice)
      ||next.selected_choice!==choice||next.category!==row.category||next.registry_id!==row.registry_id
      ||next.question_identity!==row.question_identity||next.registry_version!==row.registry_version
      ||next.target_date!==row.target_date||next.window_start!==row.window_start||next.window_end!==row.window_end
      ||next.chat_id!==row.chat_id||next.lifecycle_generation!==row.lifecycle_generation||next.auth_generation!==row.auth_generation)
      fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  }else{
    // Standalone Retract had no staged missing answer. Its server-issued undo
    // button must belong to this exact edit and revision, not another question.
    const undo=(await core.client.execute({sql:"SELECT 1 FROM journal_callback_tokens WHERE user_id=? AND interaction_id=? AND revision=? AND action='undo' LIMIT 1",
      args:[uid,row.interaction_id,row.revision]})).rows[0];
    if(!undo||row.state!=='EDITING'||parseStored(row.diagnostics_json,'JOURNAL_RETRACTION_INTENT_UNVERIFIED')?.dailyBatchParent)fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  }
  return true;
}

export async function journalCorrectionIntent(core,purge){
  if(purge.target_source_type!=='JOURNAL_FACT')return null;
  if(purge.operation_kind==='CORRECTION')return 'REPLACE';
  if(purge.operation_kind!=='DELETION'||purge.source_update_id!==null)return null;
  if(purge.replacement_receipt_id===journalIntentReceipt(core,purge,'EXPLICIT_DELETE'))return null;
  if(purge.replacement_receipt_id&&purge.replacement_receipt_id!==journalIntentReceipt(core,purge,'ANSWER_RETRACTION'))fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  const prior=(await core.client.execute({sql:"SELECT * FROM journal_events WHERE user_id=? AND logical_fact_id=? AND fact_status='ACTIVE'",
    args:[purge.user_id,purge.target_source_id]})).rows[0];
  if(await legacyRetraction(core,purge,prior))return 'RETRACT';
  if(purge.replacement_receipt_id||core.schemaVersion>=33)fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');
  return null;
}

function witness(core,purge){
  return journalIntentReceipt(core,purge,'SCOPED_REVISION_COMMITTED');
}

export async function isScopedJournalCommit(core,purge){
  if(purge.target_source_type!=='JOURNAL_FACT')return false;
  return Boolean((await core.client.execute({sql:`SELECT 1 FROM health_purge_targets WHERE user_id=? AND purge_id=?
    AND artifact_execution_mode='SHARED' AND artifact_type=? AND artifact_id=? AND state='REDACTED'`,
    args:[purge.user_id,purge.purge_id,revisionWitness,witness(core,purge)]})).rows.length);
}

export async function applyJournalCorrection(core,control,purge,intent,{redactor,handler,staged,step}){
  const {client}=core,uid=purge.user_id,id=purge.target_source_id,at=core.timestamp();
  if(!core.processing.active()||uid!==control.userId)fail('PHASE4_TRANSACTION_REQUIRED');
  const args=[uid,purge.purge_id];
  step('JOURNAL_ASSERTION_FAILED');
  if((await client.execute({sql:'SELECT 1 FROM health_purge_targets WHERE user_id=? AND purge_id=? LIMIT 1',args})).rows.length)
    fail('JOURNAL_CORRECTION_TARGETS_UNVERIFIED');
  const prior=(await client.execute({sql:"SELECT * FROM journal_events WHERE user_id=? AND logical_fact_id=? AND fact_status='ACTIVE'",args:[uid,id]})).rows[0];
  if(!readableRow(prior)||!prior.privacy_artifact_id)fail('JOURNAL_REVISION_CONFLICT');
  let value;
  if(intent==='REPLACE'){
    if(!handler||staged?.replacement_kind!=='JOURNAL_FACT'||staged.expires_at<=at)fail('PHASE4_VALID_REPLACEMENT_REQUIRED');
    value=await handler.validate(control,parseStored(staged.normalized_replacement_json,'JOURNAL_REPLACEMENT_INVALID'),{purge});
    if(value.logicalId!==id||value.expectedRevision!==prior.revision)fail('JOURNAL_REVISION_CONFLICT');
    if(value.fact.provenance_mode==='TRUSTED_REGISTRY'){
      const draft=(await client.execute({sql:'SELECT logical_fact_id,fact_revision,correction_key FROM quick_action_interactions WHERE user_id=? AND interaction_id=?',
        args:[uid,value.fact.interaction_id]})).rows[0];
      if(!draft||draft.logical_fact_id!==id||draft.fact_revision!==prior.revision||draft.correction_key!==value.fact.callback_receipt
        ||core.keys.lookup(['purge-command-v1',uid,'stage7-correct:'+draft.correction_key])!==purge.deletion_or_correction_idempotency_key
        ||prior.provenance_mode!=='TRUSTED_REGISTRY'||prior.registry_id!==value.fact.registry_id||prior.health_date!==value.fact.health_date)
        fail('JOURNAL_CORRECTION_INTENT_UNVERIFIED');
    }
  }else if(intent!=='RETRACT'||staged)fail('JOURNAL_RETRACTION_INTENT_UNVERIFIED');

  async function scrub(type,artifactId,mode){
    if(!scopedCopies.has(type)||!artifactId)fail('JOURNAL_CORRECTION_TARGETS_UNVERIFIED');
    const node={mode,type,id:artifactId};
    // For retractions retain the non-content revision so historical metric and
    // analysis provenance can still resolve its opaque artifact identity.
    const state=await redactor.apply(uid,node,{...purge,operation_kind:'CORRECTION'});
    if(state!=='REDACTED')fail('JOURNAL_CORRECTION_TARGETS_UNVERIFIED');
    await client.execute({sql:`INSERT INTO health_purge_targets(user_id,purge_id,artifact_execution_mode,artifact_type,artifact_id,state,completed_at)
      VALUES (?,?,?,?,?,?,?)`,args:[...args,mode,type,artifactId,state,at]});
  }
  step('JOURNAL_OLD_ANSWER_FAILED');
  await scrub('journal_events',prior.privacy_artifact_id,'SHARED');
  const answers=(await client.execute({sql:`SELECT privacy_artifact_id,execution_mode FROM structured_answer_events
    WHERE user_id=? AND logical_fact_id=? AND fact_revision=? AND content_state='PRESENT'`,args:[uid,id,prior.revision]})).rows;
  for(const answer of answers)await scrub('structured_answer_events',answer.privacy_artifact_id,answer.execution_mode);
  step('JOURNAL_ANSWER_COPY_FAILED');
  if(core.schemaVersion>=33){
    // Presentational copies of this precise answer only. The accepted draft is
    // the new independent assertion. Preserve all other cards and source links.
    const drafts=(await client.execute({sql:`SELECT privacy_artifact_id,interaction_id FROM quick_action_interactions
      WHERE user_id=? AND logical_fact_id=? AND fact_revision=? AND content_state='PRESENT'`,args:[uid,id,prior.revision]})).rows;
    for(const row of drafts)if(row.interaction_id!==value?.fact.interaction_id)await scrub('quick_action_interactions',row.privacy_artifact_id,'SHADOW');
    const weekly=(await client.execute({sql:`SELECT d.privacy_artifact_id FROM journal_prompt_deliveries d JOIN phase4_source_links l
      ON l.user_id=d.user_id AND l.artifact_execution_mode=d.execution_mode AND l.artifact_type='journal_prompt_deliveries' AND l.artifact_id=d.privacy_artifact_id
      WHERE l.user_id=? AND l.source_execution_mode='SHARED' AND l.source_type='JOURNAL_FACT' AND l.source_id=? AND l.unlinked_at IS NULL
      AND d.kind='WEEKLY' AND d.content_state='PRESENT' AND d.state IN ('PROPOSED','FAILED_DEFINITE','DELIVERY_STARTED')
      GROUP BY d.privacy_artifact_id`,args:[uid,prior.privacy_artifact_id]})).rows;
    for(const row of weekly)await scrub('journal_prompt_deliveries',row.privacy_artifact_id,'SHADOW');
  }
  step('JOURNAL_REPLACEMENT_COMMIT_FAILED');
  if(value)await handler.commit(control,purge,value,staged);
  else{
    const first=(await client.execute({sql:'SELECT source_event_key FROM journal_events WHERE user_id=? AND logical_fact_id=? ORDER BY revision LIMIT 1',args:[uid,id]})).rows[0];
    await client.execute({sql:`INSERT INTO journal_event_tombstones(user_id,logical_fact_id,source_event_hash,deletion_idempotency_key,deleted_at)
      VALUES(?,?,?,?,?)`,args:[uid,id,first?.source_event_key?core.keys.lookup(['journal-deleted-source-v1',uid,first.source_event_key]):null,purge.deletion_or_correction_idempotency_key,at]});
  }
  step('JOURNAL_INVALIDATION_FAILED');
  const changed=await client.execute({sql:'UPDATE phase4_user_state SET source_generation=source_generation+1,updated_at=? WHERE user_id=?',args:[at,uid]});
  if(changed.rowsAffected!==1)fail('PHASE4_PRIVACY_STATE_MISSING');
  const state=await core.userState(uid);
  await invalidateJournalCorrection(core,{userId:uid,logicalFactId:id,priorArtifactId:prior.privacy_artifact_id,priorRevision:prior.revision,
    healthDate:prior.health_date,priorCategory:prior.category,priorExposure:prior.exposure_state,generation:state.source_generation,purgeGeneration:purge.purge_generation,at});
  await client.execute({sql:`INSERT INTO health_purge_targets(user_id,purge_id,artifact_execution_mode,artifact_type,artifact_id,state,completed_at)
    VALUES(?,?,'SHARED',?,?,'REDACTED',?)`,args:[...args,revisionWitness,witness(core,purge),at]});
}

export async function verifyJournalCorrection(core,purge,redactor){
  const uid=purge.user_id,args=[uid,purge.purge_id];
  const targets=(await core.client.execute({sql:'SELECT * FROM health_purge_targets WHERE user_id=? AND purge_id=?',args})).rows;
  if(!targets.some(t=>t.artifact_type==='journal_events')||targets.some(t=>t.state!=='REDACTED'))fail('JOURNAL_CORRECTION_TARGETS_UNVERIFIED');
  for(const t of targets){
    if(t.artifact_type===revisionWitness&&t.artifact_id===witness(core,purge))continue;
    if(!scopedCopies.has(t.artifact_type))fail('JOURNAL_CORRECTION_TARGETS_UNVERIFIED');
    await redactor.verify(uid,{mode:t.artifact_execution_mode,type:t.artifact_type,id:t.artifact_id},t.state);
  }
  if((await core.client.execute({sql:'SELECT 1 FROM health_purge_replacements WHERE user_id=? AND purge_id=?',args})).rows.length)fail('PHASE4_PURGE_STAGING_REMAINS');
}
