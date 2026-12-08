import test from 'node:test';
import assert from 'node:assert/strict';
import {batchFixture,activeFacts} from './e3JournalFixture.js';
import {createUserErasure} from '../src/userErasure.js';

// Use real legacy table shapes and lineage. A correction must still succeed
// when every historical row and its original link are physically immutable.
const fixtures=[
  ['prediction_runs',40,'target_date,target_metric,model_version,status,created_at',"n,'fixture','v1','COMPLETE','t'"],
  ['prediction_models',32,'target_metric,model_version,trained_at,maturity,created_at',"n,'v1','t','READY','t'"],
  ['proactive_events',144,'health_date,idempotency_key,decision,policy_version,created_at',"n,'fixture-'||n,'SKIPPED','v1','t'"],
  ['pending_questions',16,'chat_id,question,asked_at,expires_at,status,answer_text',"'123','fixture','a','b','CLOSED','historical answer'"],
  ['telegram_operations',360,'update_id,result_json,committed_at,delivery_state',"75000+n,'{}','t','DELIVERED'"],
  ['healthspan_metrics',64000,'calculated_at,metric_key,availability,value',"'t',n,'AVAILABLE',n"],
];
function owner(table){return table==='telegram_operations'?'owner_user_id':'user_id';}

async function seed(db,small) {
  for(const [table,total,columns,values] of fixtures){
    for(const [user,size] of [['a',small?2:total],['b',1]]){
      const offset=user==='b'&&table==='telegram_operations'?'100000+':'';
      await db.execute({sql:`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
        INSERT INTO ${table}(${owner(table)},privacy_artifact_id,content_state,source_linkage_state,${columns})
        SELECT ?, 'fixture-history-'||n,'PRESENT','COMPLETE',${offset}${values} FROM seq`,args:[size,user]});
      await db.execute({sql:`INSERT INTO phase4_source_links(user_id,artifact_execution_mode,artifact_type,artifact_id,
        source_execution_mode,source_type,source_id,relationship,linked_at)
        SELECT ${owner(table)},'SHARED',?,privacy_artifact_id,'SHARED','TENANT_LEGACY',${owner(table)},'DEPENDS_ON','t'
        FROM ${table} WHERE ${owner(table)}=? AND privacy_artifact_id LIKE 'fixture-history-%'`,args:[table,user]});
    }
    for(const operation of ['UPDATE','DELETE']){
      await db.execute(`CREATE TEMP TRIGGER keep_${table}_${operation} BEFORE ${operation} ON ${table}
        WHEN OLD.privacy_artifact_id LIKE 'fixture-history-%' BEGIN SELECT RAISE(ABORT,'synthetic history modified'); END`);
    }
  }
  for(const operation of ['UPDATE','DELETE']){
    await db.execute(`CREATE TEMP TRIGGER keep_links_${operation} BEFORE ${operation} ON phase4_source_links
      WHEN OLD.artifact_id LIKE 'fixture-history-%' BEGIN SELECT RAISE(ABORT,'synthetic history link modified'); END`);
  }
}

async function totals(db) {
  const observed=[];
  for(const [table] of fixtures){
    const rows=(await db.execute(`SELECT ${owner(table)} owner,count(*) n FROM ${table}
      WHERE privacy_artifact_id LIKE 'fixture-history-%' AND content_state='PRESENT' GROUP BY owner ORDER BY owner`)).rows;
    const links=(await db.execute({sql:`SELECT user_id owner,count(*) n FROM phase4_source_links
      WHERE artifact_type=? AND artifact_id LIKE 'fixture-history-%' AND unlinked_at IS NULL GROUP BY owner ORDER BY owner`,args:[table]})).rows;
    observed.push([rows.map(r=>[r.owner,r.n]),links.map(r=>[r.owner,r.n])]);
  }
  return observed;
}

for(const small of [true,false]){
  test('editing one answer leaves both tenants’ historical rows and provenance intact '+(small?'(small)':'(64k)'),async t=>{
    const f=await batchFixture(t,{ready:true});
    let card=await f.tap(f.first,'Yes');
    card=await f.tap(card,'Edit');
    const db=f.db.raw;
    await seed(db,small);
    const before=await totals(db);
    assert.deepEqual(before,fixtures.map(([,n])=>{
      const group=[['a',small?2:n],['b',1]];
      return [group,group];
    }));
    await f.tap(card,'No');
    const facts=await activeFacts(f);
    assert.equal(facts.length,1);
    assert.equal(facts[0].answer_polarity,'NO');
    assert.equal(facts[0].revision,2);
    assert.deepEqual(await totals(db),before);
    const state=(await db.execute("SELECT pending_purge_count n FROM phase4_user_state WHERE user_id='a'")).rows[0];
    assert.equal(state.n,0);
    if(small){
      // These test-only triggers model the correction contract. The separately
      // confirmed account-erasure path must still remove the retained history.
      for(const [table] of fixtures){
        for(const operation of ['UPDATE','DELETE'])await db.execute(`DROP TRIGGER keep_${table}_${operation}`);
      }
      for(const operation of ['UPDATE','DELETE'])await db.execute(`DROP TRIGGER keep_links_${operation}`);
      const revoke=async token=>{assert.equal(token,'synthetic');return true;};
      const engine=createUserErasure({db:f.db,keys:f.keys,now:f.core.now,revoke,environment:{OWNER_USER_IDS:'b'}});
      await engine.fence('a',{expectedLife:f.user.lifecycleGeneration});
      assert.equal((await engine.eraseDisabled('a')).status,'ERASED');
      assert.equal(await f.db.getUser('a'),null);
      assert.deepEqual(await totals(db),fixtures.map(()=>[[['b',1]],[['b',1]]]));
    }
  });
}
