import test from 'node:test';
import assert from 'node:assert/strict';
import {stage7Fixture} from './stage7Fixture.js';
import {associationPairMask,calculateAssociations} from '../src/onDemandAssociations.js';
import {latestMemory,updateAssociationMemory,hasPendingAssociationMemory} from '../src/associationMemory.js';
import {invalidateJournalCorrection} from '../src/journalCorrectionAnalytics.js';
import {localDate,addDays} from '../src/time.js';

const at=new Date('2026-09-18T17:10:00.000Z'); // Taipei September 19
const today=localDate(at,'Asia/Taipei'),factId='e'.repeat(64);
const reader={assertFresh:async()=>true};

function calculate({refs=true,remove=false,ignored=false}={}){
 const facts=[],days=[];
 for(let i=0;i<10;i++){
  const day=addDays(today,-i);
  days.push({health_date:day,hrv:i<5?45:75});
  if(i===0&&remove)continue;
  facts.push({category:'alcohol',health_date:addDays(day,-1),exposure_state:i<5?'EXPOSED':'CONFIRMED_UNEXPOSED',
   fact_status:'ACTIVE',content_state:'PRESENT',...(refs?{privacy_artifact_id:i===0?factId:String(i).padStart(64,'0')}: {})});
 }
 if(ignored)for(const state of ['UNKNOWN','SKIPPED',null])facts.push({category:'alcohol',health_date:addDays(today,-1),exposure_state:state,
  fact_status:'ACTIVE',content_state:'PRESENT',privacy_artifact_id:'c'.repeat(64)});
 return calculateAssociations({facts,days,today});
}

async function invalidate(f,{priorArtifactId=factId,priorCategory='alcohol',healthDate=addDays(today,-1),logicalFactId,priorExposure}={}){
 return f.db.transaction(async()=>{
  await f.db.raw.execute({sql:'UPDATE phase4_user_state SET source_generation=source_generation+1,purge_generation=purge_generation+1,pending_purge_count=2 WHERE user_id=?',args:['a']});
  const state=await f.core.userState('a');
  const result=await invalidateJournalCorrection(f.core,{userId:'a',priorArtifactId,priorCategory,healthDate,logicalFactId,priorExposure,
   generation:state.source_generation,purgeGeneration:state.purge_generation-1,at:at.toISOString()});
  // Simulates the owner's two committed T2s before the next natural night read.
  await f.db.raw.execute("UPDATE phase4_user_state SET pending_purge_count=0 WHERE user_id='a'");
  return result;
 });
}
test('only a contributing revision is held; the natural writer retries a failed recomputation, links history and uses corrected evidence',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 const job={db:f.db,user:f.user,reader,now:at,view:calculate()};
 await updateAssociationMemory(job);
 await updateAssociationMemory({...job,user:await f.db.getUser('b')});
 const original=(await latestMemory(f.db,'a'))[0],other=(await latestMemory(f.db,'b'))[0];
 assert.equal(JSON.parse(original.evidence_json).inputFactRefs.length,10);
 assert.equal(JSON.parse(original.evidence_json).view.today,today);
 assert.equal((await invalidate(f,{priorArtifactId:'b'.repeat(64)})).legacyInvalidated,0);
 assert.equal((await invalidate(f,{priorCategory:'caffeine'})).legacyInvalidated,0);
 assert.equal((await invalidate(f,{healthDate:addDays(today,-91)})).legacyInvalidated,0);
 assert.equal((await invalidate(f)).legacyInvalidated,1);
 assert.equal(await f.db.getInsight('a',original.id),null);
 assert.deepEqual(await f.db.getActiveInsights('a'),[]);
 assert.deepEqual(await latestMemory(f.db,'a'),[]);
 assert.equal((await f.db.getInsightHistory('a',original.id))[0].evidence_json,original.evidence_json);
 assert.equal(await hasPendingAssociationMemory(f.db,'a'),true);
 const fresh={...job,view:calculate({remove:true})};
 await assert.rejects(updateAssociationMemory({...fresh,reader:{assertFresh:async()=>{throw Error('FENCED');}}}),/FENCED/);
 assert.equal(await hasPendingAssociationMemory(f.db,'a'),true);
 await updateAssociationMemory(fresh);
 const current=(await latestMemory(f.db,'a'))[0];
 assert.equal(current.supersedes_id,original.id);
 assert.equal(current.version,original.version+1);
 assert.equal(current.status,'HYPOTHESIS');assert.equal(current.effect_size,null);
 assert.equal(JSON.parse(current.evidence_json).view.topics[0].status,'INSUFFICIENT');
 assert.equal(JSON.parse(current.evidence_json).inputFactRefs.includes(factId),false);
 assert.equal(await hasPendingAssociationMemory(f.db,'a'),false);
 await updateAssociationMemory(fresh);
 assert.deepEqual((await f.db.getInsightHistory('a',current.id)).map(row=>row.id),[current.id,original.id]);
 assert.deepEqual((await latestMemory(f.db,'b'))[0],other);
});
test('pre-manifest B2 result is re-evaluated only for the affected local-day cohort, never from a tenant-wide legacy edge',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 const oldView=calculate({refs:false});delete oldView[associationPairMask]; // v1 had neither manifest.
 const job={db:f.db,user:f.user,reader,now:at,view:oldView};
 await updateAssociationMemory(job);
 const first=(await latestMemory(f.db,'a'))[0];
 assert.equal(Object.hasOwn(JSON.parse(first.evidence_json),'inputFactRefs'),false);
 const jobs=async()=>(await f.db.raw.execute("SELECT * FROM phase4_jobs WHERE user_id='a' ORDER BY job_kind")).rows;
 const priorJobs=await jobs();
 const unrelated=await f.db.createInsight('a',{insightType:'other',subject:'unrelated',statement:'synthetic',evidence:{fixture:true}});
 assert.equal((await invalidate(f,{healthDate:today})).legacyInvalidated,0);
 const result=await invalidate(f,{healthDate:addDays(today,-90)});
 assert.deepEqual(result,{legacyInvalidated:1,shadowInvalidated:0});
 assert.equal((await f.db.getInsight('a',unrelated)).invalidated_at,null);
 assert.deepEqual(await jobs(),priorJobs);
 await updateAssociationMemory({...job,view:calculate()});
 const current=(await latestMemory(f.db,'a'))[0];
 assert.equal(current.supersedes_id,first.id);
 assert.equal(current.status,'EMERGING');assert.equal(JSON.parse(current.evidence_json).inputFactRefs.length,10);
});
test('unsupported serving SHADOW dependence rolls back without advancing a tenant generation; expired history and other results remain unchanged',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 const row=async(id)=>(await f.db.raw.execute({sql:"SELECT input_generation FROM phase4_computation_state WHERE user_id=? AND execution_mode='SHADOW'",args:[id]})).rows[0];
 const a=await row('a'),b=await row('b');
 const seed=async(id,expiresAt,revisionSource)=>{
  await f.db.raw.execute({sql:`INSERT INTO observation_episodes(user_id,execution_mode,episode_id,fingerprint,episode_family_key,state,
    opened_at,updated_at,created_at,expires_at,input_generation,lifecycle_generation,auth_generation,content_state,source_linkage_state,privacy_artifact_id)
    VALUES('a','SHADOW',?,?,?,'OPEN',?,?,?,?,?,1,1,'PRESENT','COMPLETE',?)`,
   args:[id,id,id,at.toISOString(),at.toISOString(),at.toISOString(),expiresAt,a.input_generation,id]});
  await f.db.raw.execute({sql:`INSERT INTO phase4_source_links(user_id,artifact_execution_mode,artifact_type,artifact_id,source_execution_mode,source_type,source_id,relationship,linked_at)
    VALUES('a','SHADOW','observation_episodes',?,'SHARED','JOURNAL_FACT',?,?,?)`,args:[id,revisionSource,'INPUT_GENERATION:'+a.input_generation,at.toISOString()]});
 };
 await seed('past','2026-09-18T17:09:00.000Z',factId);
 await seed('other','2026-09-21T17:09:00.000Z','b'.repeat(64));
 const history=async()=>(await f.db.raw.execute("SELECT * FROM observation_episodes WHERE user_id='a' ORDER BY episode_id")).rows;
 const links=async()=>(await f.db.raw.execute("SELECT * FROM phase4_source_links WHERE artifact_type='observation_episodes' ORDER BY artifact_id")).rows;
 const prior=await history(),priorLinks=await links();
 assert.equal((await invalidate(f)).shadowInvalidated,0);
 assert.deepEqual(await row('a'),a);
 assert.deepEqual(await history(),prior);
 assert.deepEqual(await links(),priorLinks);
 await seed('current','2026-09-21T17:09:00.000Z',factId);
 const retained=await history(),named=await links();
 const collectJobs=async()=>(await f.db.raw.execute("SELECT * FROM phase4_jobs ORDER BY user_id,execution_mode,job_kind")).rows;
 const oldJobs=await collectJobs();
 const oldState=await f.core.userState('a');
 await assert.rejects(invalidate(f),{code:'JOURNAL_SHADOW_REBUILD_UNAVAILABLE'});
 assert.deepEqual(await f.core.userState('a'),oldState);
 assert.deepEqual(await row('a'),a);assert.deepEqual(await row('b'),b);
 assert.deepEqual(await history(),retained);
 assert.deepEqual(await links(),named);
 assert.deepEqual(await collectJobs(),oldJobs);
});
test('a terminal B2 notification is withdrawn without reviving the retired topic or displaying a previous active tip',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 const job={db:f.db,user:f.user,reader,view:calculate(),now:at};
 await updateAssociationMemory(job);
 const old=(await latestMemory(f.db,'a'))[0];
 const retired=await f.db.createInsight('a',{insightType:'journal_association',subject:old.subject,
  statement:'synthetic terminal notification',evidence:JSON.parse(old.evidence_json),status:'RETIRED',supersedesId:old.id,version:2});
 assert.equal((await invalidate(f)).legacyInvalidated,1);
 assert.equal(await hasPendingAssociationMemory(f.db,'a'),false);
 assert.deepEqual(await f.db.getActiveInsights('a'),[]);
 await updateAssociationMemory(job);
 assert.deepEqual(await latestMemory(f.db,'a'),[]);
 assert.deepEqual((await f.db.getInsightHistory('a',retired)).map(row=>row.id),[retired,old.id]);
});
test('independent legacy chains may share a subject; an exact unknown active writer rolls T1 back and a superseded input is history',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 const value={insightType:'older_analysis',subject:'shared-synthetic',statement:'synthetic',evidence:{recipe:'unregistered'},status:'EMERGING'};
 const id=await f.db.createInsight('a',value);
 const other=await f.db.createInsight('a',value);
 const old=(await f.db.getInsight('a',id)).privacy_artifact_id;
 await f.db.raw.execute({sql:`INSERT INTO phase4_source_links(user_id,artifact_execution_mode,artifact_type,artifact_id,source_execution_mode,source_type,source_id,relationship,linked_at)
  VALUES('a','SHARED','health_insights',?,'SHARED','JOURNAL_FACT',?,'DEPENDS_ON',?)`,args:[old,factId,at.toISOString()]});
 await assert.rejects(invalidate(f),{code:'JOURNAL_LEGACY_REBUILD_UNAVAILABLE'});
 assert.deepEqual((await f.db.getActiveInsights('a')).map(row=>row.id),[other,id]);
 assert.equal((await f.db.getInsight('a',id)).invalidated_at,null);
 const successor=await f.db.createInsight('a',{...value,version:2,supersedesId:id});
 assert.deepEqual(await invalidate(f),{legacyInvalidated:0,shadowInvalidated:0});
 assert.deepEqual((await f.db.getActiveInsights('a')).map(row=>row.id),[successor,other]);
 // A pre-existing held result in a different chain cannot mask this active peer.
 await f.db.raw.execute({sql:'UPDATE health_insights SET invalidated_at=? WHERE user_id=? AND id=?',args:[at.toISOString(),'a',successor]});
 assert.deepEqual((await f.db.getActiveInsights('a')).map(row=>row.id),[other]);
 assert.deepEqual((await f.db.getInsightHistory('a',successor)).map(row=>row.id),[successor,id]);
});
test('unknown answers, days without matched WHOOP inputs, and corrections leaving the same cohort do not withdraw B2',async t=>{
 const f=await stage7Fixture(t,{now:()=>at});
 await updateAssociationMemory({db:f.db,user:f.user,reader,now:at,view:calculate({ignored:true})});
 const first=(await latestMemory(f.db,'a'))[0],evidence=JSON.parse(first.evidence_json);
 assert.equal(evidence.inputFactRefs.includes('c'.repeat(64)),false);
 assert.equal(evidence.inputFactRefs.length,10);
 assert.equal((await invalidate(f,{healthDate:addDays(today,-12)})).legacyInvalidated,0);
 const day=addDays(today,-1);
 await f.db.addJournalEvent('a',{category:'alcohol',healthDate:day,eventAt:at.toISOString(),numericValue:1},{now:at});
 assert.equal((await invalidate(f,{logicalFactId:'synthetic-old',priorExposure:'EXPOSED'})).legacyInvalidated,0);
 assert.equal((await invalidate(f,{logicalFactId:'synthetic-unknown',priorExposure:null})).legacyInvalidated,0);
 // This late assertion did not exist when the legacy evaluation ran, even if
 // it refers to a health date that was inside that evaluation's window.
 const previousDay=addDays(today,-2),later=new Date(at.getTime()+3600000);
 const late=await f.db.addJournalEvent('a',{category:'alcohol',healthDate:previousDay,eventAt:later.toISOString(),numericValue:1},{now:later});
 const logical=(await f.db.raw.execute({sql:'SELECT logical_fact_id FROM journal_events WHERE user_id=? AND id=?',args:['a',late]})).rows[0].logical_fact_id;
 assert.equal((await invalidate(f,{logicalFactId:logical,healthDate:previousDay,priorExposure:'CONFIRMED_UNEXPOSED'})).legacyInvalidated,0);
 assert.deepEqual((await latestMemory(f.db,'a'))[0],first);
});
