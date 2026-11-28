import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,now} from './accountSelfServiceFixture.js';
import {createFamilySharing} from '../src/familySharing.js';
import {createWhoopClient} from '../src/whoop.js';

test('disconnect shows only white family placeholder; never loads health history or sends to disconnected recipient',async t=>{
 const f=await setup(t),rows=await f.family.store.members();await f.db.transaction(()=>f.family.store.change({actor:rows[0],peer:rows[1],category:'daily',kind:'grant',value:true}));
 let view=await f.open();view=await f.click(view,'disconnect');await f.click(view,'confirm');
 const current=await f.family.store.members(),state=await f.family.store.state();assert.equal(current.find(r=>r.id==='a').connected,0);assert.equal(f.family.store.allowed(state,current,'a','b','daily'),true);assert.equal(f.family.store.allowed(state,current,'a','b','alert'),false);
 let reads=0,sent=[];const family=createFamilySharing({db:f.db,keys:f.keys,environment:{FAMILY_SHARING:'on',FAMILY_GROUP_USER_IDS:'a,b'},now,send:async x=>{sent.push(x);return {message_id:99};}});
 t.mock.method(f.db,'getSleeps',()=>{reads++;throw Error('NO_HISTORY');});t.mock.method(f.db,'getRecoveries',()=>{reads++;throw Error('NO_HISTORY');});
 await family.tick();assert.equal(reads,0);assert.equal(sent.length,1);assert.match(sent[0].reply.text,/⚪/);assert.equal(sent[0].chatId,'102');
});

test('cleared tokens cannot refresh or call WHOOP, even through an existing client',async t=>{
 const f=await setup(t);let calls=0;const client=createWhoopClient({db:f.db,userId:'a',clientId:'synthetic',clientSecret:'synthetic',expectedLifecycleGeneration:f.input.user.lifecycleGeneration,fetchImpl:()=>{calls++;throw Error('FORBIDDEN');}});
 let view=await f.open();view=await f.click(view,'disconnect');await f.click(view,'confirm');
 await assert.rejects(client.apiGet('/user/profile/basic'),/WHOOP/);assert.equal(calls,0);
});

