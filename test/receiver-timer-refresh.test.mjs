import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createExecutionBudget, withExecutionBudget } from '../src/executionBudget.js';
import { processingTransactions } from '../src/processingTransaction.js';
import { ownReceiverScopes, retireReceiverScopes } from '../src/receiverScopeLifetime.js';

function sharedProviderTimer() {
  let complete;
  const nextFire = () => new Promise(resolve => { complete = resolve; });
  const firstFire = nextFire();
  const timer = setTimeout(() => complete(), 2);
  return { timer, firstFire, nextFire };
}

// Only the fence closes over the per-receiver budget and facade. They are
// deliberately absent from the shared Timeout's own callback.
async function exerciseReceiver(provider) {
  const budget = createExecutionBudget({ budgetMs: 30_000 });
  let reads = 0;
  const base = {
    closed: false,
    execute() {
      assert.equal(this.closed, false);
      reads++;
      provider.timer.refresh();
      return { rows: [] };
    },
  };
  ownReceiverScopes(base);
  const receiver = processingTransactions(base);
  let checks = 0;
  const fence = () => {
    checks++;
    budget.assert();
    assert.equal(receiver.client.closed, false);
  };
  const refs = { budget: new WeakRef(budget), facade: new WeakRef(receiver.client) };
  const fired = provider.nextFire();
  try {
    await withExecutionBudget(budget, () => receiver.withFence(fence, () => receiver.client.execute('SELECT 1')));
    await fired;
    await nextTurn();
    assert.equal(reads, 1);
    assert.ok(checks > 0);
  } finally {
    budget.close();
    base.closed = true;
    retireReceiverScopes(base);
  }
  return refs;
}

test('a reused provider timer can outlive every retired receiver without retaining its fence, budget or facade', async t => {
  assert.equal(typeof global.gc, 'function', 'run with --expose-gc, as in test:current');
  const provider = sharedProviderTimer();
  t.after(() => clearTimeout(provider.timer));
  await provider.firstFire;
  await nextTurn();
  const refs = [];
  for (let i = 0; i < 12; i++) refs.push(await exerciseReceiver(provider));

  // Reinitialise the exhausted timer in a neutral context to overwrite the
  // single shared execution-budget slot. Disabled receiver-specific slots
  // on the same native resource are precisely the regression under test.
  const fired = provider.nextFire();
  provider.timer.refresh();
  await fired;
  for (let i = 0; i < 6; i++) {
    await nextTurn();
    global.gc();
  }
  const live = Object.fromEntries(['budget', 'facade'].map(key => [key, refs.filter(ref => ref[key].deref()).length]));
  // The shared timer stays reachable and usable throughout GC.
  const stillFires = provider.nextFire();
  provider.timer.refresh();
  await stillFires;
  assert.deepEqual(live, { budget: 0, facade: 0 });
});

test('a delayed continuation keeps its original cancelled fence while the receiver is open', async () => {
  let reads = 0;
  const base = { closed: false, execute: () => { reads++; return { rows: [] }; } };
  ownReceiverScopes(base);
  const receiver = processingTransactions(base);
  const budget = createExecutionBudget({ budgetMs: 30_000 });
  let release;
  const later = new Promise(resolve => { release = resolve; });
  let pending;
  try {
    receiver.withFence(() => budget.assert(), () => {
      pending = later.then(() => receiver.client.execute('SELECT 1'));
    });
    budget.cancel();
    release();
    await assert.rejects(pending, { code: 'SYNC_CANCELLED' });
    assert.equal(reads, 0);
    await receiver.client.execute('SELECT 1');
    assert.equal(reads, 1);
  } finally {
    budget.close();
    base.closed = true;
    retireReceiverScopes(base);
  }
});
