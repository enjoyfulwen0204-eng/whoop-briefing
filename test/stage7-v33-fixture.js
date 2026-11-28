/** Stage 7 regression adapter for the production recovery v33 contract.
 * Historical v34 requests run against v33 without changing assertions or production Admission.
 * Test-only authority. Callers cannot supply a database, URL, client, transport,
 * binding or credentials. Each invocation owns a fresh in-memory fixture. */
import {createSchemaTransitionRuntimeProfile,SCHEMA_TRANSITION_PROFILE} from '../src/schemaTransitionProfile.js';
import {createNodeSqliteMemoryClient} from './nativeSqliteFixture.js';
import { composeDb } from '../src/db.js';
import { fixtureKeys } from './localDb.js';
import { buildPhase4Core, fail } from '../src/phase4Core.js';
import { composePhase4Stores } from '../src/phase4Repositories.js';

export async function syntheticStage7V33Fixture(t,options={}) {
  if(Object.keys(options).some(k=>!['now','targetVersion','ownedConnection'].includes(k)))fail('SYNTHETIC_FIXTURE_EXTERNAL_INPUT_FORBIDDEN');
  const {now=()=>new Date('2026-09-19T00:00:00.000Z'),targetVersion=33,ownedConnection=false}=options;
  if(typeof ownedConnection!=='boolean')fail('SYNTHETIC_FIXTURE_EXTERNAL_INPUT_FORBIDDEN');
  if(![33,34,35].includes(targetVersion))fail('SYNTHETIC_FIXTURE_VERSION_INVALID');
  // Own one Node SQLite memory connection while retaining the installed
  // libsql SQL executor and transaction implementation. Processing serializes
  // root transactions; production/owned-file driver tests remain separate.
  let db;
  if(ownedConnection)fail('SYNTHETIC_V33_OWNED_OPTION_UNSUPPORTED');
  const {client}=createNodeSqliteMemoryClient();
  const runtimeProfile=createSchemaTransitionRuntimeProfile({environment:{PHASE4_EXECUTION_PROFILE:SCHEMA_TRANSITION_PROFILE},keys:fixtureKeys});
  db=composeDb(client,{phase4Keys:fixtureKeys,runtimeProfile});
  t.after(()=>db.close());
  if((await db.raw.execute('PRAGMA database_list')).rows.some(r=>r.file!==''))fail('SYNTHETIC_DATABASE_NOT_MEMORY');
  await db.migrate({targetVersion:33});
  const connection=db.raw;
  const build=()=>buildPhase4Core({processing:{client:connection,transaction:db.transaction,active:db.processingTransactionActive,afterCommit:db.afterProcessingCommit,afterCompletion:db.afterProcessingCompletion},keys:fixtureKeys,now,
    authorizeMode(mode,client){if(client!==connection || !['SHADOW','LIVE'].includes(mode))fail('SYNTHETIC_AUTHORITY_MISMATCH');}});
  const core=await build();
  for(const id of ['a','b']) {
    await db.createUser({id,displayName:'Synthetic',timezone:'Asia/Taipei',status:'ACTIVE'},{now:now()});
    await core.initializeTenant(id,'SHADOW');
  }
  return {db,core,stores:composePhase4Stores(core),keys:fixtureKeys,fakeTransport:Object.freeze({kind:'IN_MEMORY_FAKE_ONLY'}),
    restart:async()=>{const restarted=await build();return {core:restarted,stores:composePhase4Stores(restarted)};}};
}
