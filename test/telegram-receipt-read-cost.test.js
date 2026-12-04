import test from 'node:test';
import assert from 'node:assert/strict';
import NodeSqliteMemoryDatabase from './nativeSqliteFixture.js';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';

test('Telegram authorizes both current receipt links by artifact and preserves conversation order',async t=>{
  const {db,core}=await syntheticStage7V33Fixture(t);
  const now=core.now(),owner='fixture-owner',conversationKey='tg:123',updateId=101;
  await db.claimTelegramUpdate(updateId,{owner,conversationKey,now});
  await db.markTelegramUpdateProcessing(updateId,{owner,now});
  const reply=await db.processTelegramOperation(updateId,{owner,ownerUserId:'a',now:()=>now},()=>({userId:'a',reply:'fixture'}));
  await db.releaseTelegramReply(reply);

  const {rows:[receipt]}=await db.raw.execute({sql:'SELECT privacy_artifact_id FROM telegram_operations WHERE update_id=?',args:[updateId]});
  const onLinks=" WHERE user_id='a' AND artifact_type='telegram_operations' AND artifact_id=?";
  const modify=(set,extra='')=>db.raw.execute({sql:'UPDATE phase4_source_links SET '+set+onLinks+extra,args:[receipt.privacy_artifact_id]});
  await modify("artifact_execution_mode='LIVE'"," AND relationship LIKE 'RECEIPT_FENCE:%'");
  await modify("artifact_execution_mode='SHADOW',unlinked_at='2026-09-18T00:00:00Z'"," AND relationship LIKE 'RECEIPT_SOURCE:%'");

  let statement;
  const original=NodeSqliteMemoryDatabase.prototype.prepare;
  t.mock.method(NodeSqliteMemoryDatabase.prototype,'prepare',function(sql){
    if(sql.includes('UPDATE telegram_operations')&&sql.includes('FROM phase4_source_links sl'))statement=sql;
    return original.call(this,sql);
  });
  const authorize=()=>db.markDeliveryStarted(updateId,{owner,conversationKey,now});
  assert.equal(await authorize(),false);
  await modify('unlinked_at=NULL'," AND relationship LIKE 'RECEIPT_SOURCE:%'");
  await db.claimTelegramUpdate(updateId-1,{owner,conversationKey,now});
  assert.equal(await authorize(),false);
  await db.completeTelegramUpdate(updateId-1,{owner,now});
  assert.equal(await authorize(),true);
  assert.equal(await authorize(),false);

  const plan=await db.raw.execute({sql:'EXPLAIN QUERY PLAN '+statement,args:Array(statement.match(/\?/g).length).fill(null)});
  for(const alias of ['sl','ss']){
    const lookup=plan.rows.find(row=>row.detail.startsWith('SEARCH '+alias+' '));
    assert.match(lookup?.detail??'',/user_id=\? AND artifact_execution_mode=\? AND artifact_type=\? AND artifact_id=\?/);
  }
});
