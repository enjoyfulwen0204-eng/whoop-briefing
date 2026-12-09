import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {processingTransactions} from '../src/processingTransaction.js';
import {createReceiverScope,ownReceiverScopes,retireReceiverScopes,shareReceiverScopes} from '../src/receiverScopeLifetime.js';

function gate(){
 let open;
 const wait=new Promise(resolve=>{open=resolve;});
 return {open,wait};
}

test('receiver contexts isolate overlapping requests, restore nested values and preserve independent scopes',async()=>{
 const first={closed:false},second={closed:false},alias={};
 ownReceiverScopes(first);ownReceiverScopes(second);shareReceiverScopes(first,alias);
 const scope=createReceiverScope(first),extra=createReceiverScope(alias),peer=createReceiverScope(second);
 const external=new AsyncLocalStorage(),ready=gate(),finish=gate();
 try{
  const a=external.run('outer',()=>scope.run('request-a',()=>extra.run('private-reader',async()=>{
   ready.open();await finish.wait;
   assert.equal(external.getStore(),'outer');
   assert.equal(scope.getStore(),'request-a');assert.equal(extra.getStore(),'private-reader');
   assert.equal(peer.getStore(),undefined);
   assert.throws(()=>scope.run('nested',()=>{
    assert.equal(scope.getStore(),'nested');assert.equal(extra.getStore(),'private-reader');throw Error('synthetic');
   }),/synthetic/);
   assert.equal(scope.getStore(),'request-a');
  })));
  await ready.wait;
  await scope.run('request-b',()=>peer.run('peer',async()=>{
   assert.equal(scope.getStore(),'request-b');assert.equal(extra.getStore(),undefined);
   assert.equal(peer.getStore(),'peer');assert.equal(external.getStore(),undefined);
   await assert.rejects(scope.run(undefined,async()=>{
    assert.equal(scope.getStore(),undefined);assert.equal(peer.getStore(),'peer');throw Error('nested-rejected');
   }),/nested-rejected/);
   assert.equal(scope.getStore(),'request-b');
  }));
  finish.open();await a;
  assert.equal(scope.getStore(),undefined);assert.equal(peer.getStore(),undefined);
 }finally{finish.open();first.closed=true;second.closed=true;retireReceiverScopes(first);retireReceiverScopes(second);}
});

test('close drains entered callbacks and fences retired descendants without affecting peer or unowned contexts',async()=>{
 const first={closed:false},second={closed:false};
 ownReceiverScopes(first);ownReceiverScopes(second);
 const owned=createReceiverScope(first),peer=createReceiverScope(second),unowned=createReceiverScope({});
 const processing=processingTransactions(first);
 assert.ok(unowned instanceof AsyncLocalStorage);
 const ready=gate(),finish=gate(),wake=gate();
 let detached;
 try{
  const active=owned.run('first',()=>peer.run('peer',async()=>{
   detached=wake.wait.then(async()=>{
    assert.throws(()=>owned.getStore(),/RECEIVER_OWNER_CLOSED/);assert.equal(peer.getStore(),'peer');
    await peer.run('nested-peer',async()=>{
     assert.equal(peer.getStore(),'nested-peer');
     assert.throws(()=>owned.getStore(),/RECEIVER_OWNER_CLOSED/);
     await assert.rejects(async()=>processing.assertFences(),/RECEIVER_OWNER_CLOSED/);
    });
   });
   ready.open();await finish.wait;assert.equal(owned.getStore(),'first');assert.equal(peer.getStore(),'peer');
  }));
  await ready.wait;first.closed=true;retireReceiverScopes(first);
  finish.open();await active;
  assert.throws(()=>owned.run('later',()=>{}),/RECEIVER_OWNER_CLOSED/);
  wake.open();await detached;
  retireReceiverScopes(first);assert.equal(owned.getStore(),undefined);
  assert.equal(await unowned.run('unowned',async()=>unowned.getStore()),'unowned');
 }finally{finish.open();wake.open();second.closed=true;retireReceiverScopes(second);unowned.disable();}
});
