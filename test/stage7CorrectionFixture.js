import assert from 'node:assert/strict';
import {batchFixture,callbackFor} from './e3JournalFixture.js';
import {createStage7Development} from '../src/stage7Development.js';
import {createBetaEnrollment,DISCLAIMER_VERSION} from '../src/betaEnrollment.js';

export async function interruptedCorrection(t,{choice='No',beforeCorrection}={}){
  let clock=Date.parse('2026-09-19T00:00:00Z');
  const now=()=>new Date(clock);
  const f=await batchFixture(t,{targetVersion:35,ready:true,now});
  await beforeCorrection?.(f);
  const peer=()=>f.db.raw.execute("SELECT purge_generation,pending_purge_count,source_generation FROM phase4_user_state WHERE user_id='b'").then(x=>x.rows[0]);
  const peerBefore=await peer();
  const card=await f.tap(await f.tap(f.first,'Yes'),'Edit');
  const callback=callbackFor(card,choice,'accepted-before-restart');
  await f.db.raw.execute(`CREATE TEMP TRIGGER reject_correction BEFORE UPDATE OF state ON health_plaintext_purges
    WHEN OLD.state='ADMITTED' AND NEW.state='DB_REDACTED' BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END`);
  const actor={user:f.user,chatId:'123'};
  await assert.rejects(f.companion.handle({...actor,callback}));
  const command=()=>f.db.raw.execute("SELECT purge_id,state,attempt,operation_kind FROM health_plaintext_purges WHERE user_id='a' ORDER BY purge_generation LIMIT 1").then(x=>x.rows[0]);
  const fence=()=>f.db.raw.execute("SELECT pending_purge_count AS n FROM phase4_user_state WHERE user_id='a'").then(x=>x.rows[0].n);
  assert.equal((await command()).state,'ADMITTED');
  assert.equal(await fence(),1);
  const next=await f.restart();
  const companion=await createStage7Development({...f,...next});
  const advance=ms=>{clock+=ms;};
  const allow=()=>f.db.raw.execute('DROP TRIGGER reject_correction');
  async function verify(){
    assert.equal((await command()).state,'COMPLETE');
    assert.equal(await fence(),0);
    assert.deepEqual(await peer(),peerBefore);
    const rows=(await f.db.raw.execute("SELECT fact_status,content_state,registered_choice,answer_polarity,note FROM journal_events WHERE user_id='a' ORDER BY revision")).rows;
    assert.equal(rows.length,choice==='No'?2:1);
    assert.deepEqual({...rows[0]},{fact_status:'SUPERSEDED',content_state:'REDACTED',registered_choice:null,answer_polarity:null,note:null});
    if(choice==='No') assert.deepEqual({...rows[1]},{fact_status:'ACTIVE',content_state:'PRESENT',registered_choice:'NO',answer_polarity:'NO',note:null});
    assert.equal(f.provider.calls.length,1);
  }
  return {...f,companion,actor,callback,command,fence,now,advance,allow,verify};
}

export async function journalEnrollment(f){
  const environment={STAGE7_COMPANION:'on',STAGE7_AUTOMATIC:'on',BETA_MAX_USERS:'7',REGISTRATION_MODE:'closed'};
  const beta=createBetaEnrollment({db:f.db,keys:f.keys,environment,now:f.now});
  await beta.write('member',f.user.id,{consent:{version:DISCLAIMER_VERSION,at:f.now().toISOString()}});
  return environment;
}
