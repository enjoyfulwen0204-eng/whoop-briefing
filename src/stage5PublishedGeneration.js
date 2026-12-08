import {fail} from './phase4Core.js';

// Shared with the correction transaction. A completed input generation alone
// cannot publish typed SHADOW results on the signed-producer schema.
export async function hasPublishedStage5Generation(core,{userId,executionMode,inputGeneration,completedGeneration}){
  if(executionMode!=='SHADOW'||completedGeneration!==inputGeneration)return false;
  // A facade retained across a controlled migration cannot keep the old
  // publication contract. Read the durable schema, never a captured version.
  const runtimeVersion=Number((await core.client.execute('SELECT MAX(version) AS v FROM schema_version')).rows[0].v);
  // v35 adds separate LIVE siblings; this remains the frozen SHADOW-only
  // inventory and its original finalized producer/source/evidence checks.
  if(runtimeVersion>35)fail('phase4_schema_version_mismatch');
  if(runtimeVersion<32)return true;
  const producers=(await core.client.execute({sql:`SELECT p.*,e.state,e.phase,e.generation AS final_generation,e.execution_seq AS final_seq
    FROM phase4_execution_producers p JOIN phase4_executions e ON e.execution_id=p.producing_execution_id
    WHERE p.user_id=? AND p.execution_mode=? AND p.input_generation=? ORDER BY p.execution_seq DESC`,args:[userId,executionMode,inputGeneration]})).rows;
  return producers.length>0&&producers.every(p=>p.state==='FINALIZED_SUCCESS'&&p.phase==='STAGE6_DRAIN'
    &&p.execution_seq===p.final_seq&&p.producing_generation<=p.final_generation
    &&p.tenant_proof===core.keys.lookup(['execution-producer-v1',userId,executionMode,inputGeneration,
      p.producing_execution_id,p.execution_seq,p.producing_generation]));
}
