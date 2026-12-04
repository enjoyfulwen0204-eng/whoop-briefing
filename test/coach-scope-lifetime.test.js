import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createCoach } from '../src/coach.js';
import { COACH } from '../src/config.js';

test('settled coach requests release their timers on success, retry, failure and cancellation', async t => {
  const requests = new AsyncLocalStorage();
  const timers = new Set();
  const observer = createHook({
    init(id, type) {
      if (type === 'Timeout' && requests.getStore()) timers.add(id);
    },
    destroy(id) { timers.delete(id); },
  });
  observer.enable();
  t.after(() => { observer.disable(); requests.disable(); });

  for (const outcome of ['success', 'retry', 'failure', 'cancel']) {
    const caller = new AbortController();
    let attempts = 0;
    const coach = createCoach({userId: null, env: {}, signal: caller.signal,
      maxRetries: 2, backoffFor: () => 0, fetchImpl: async (_url, {signal}) => {
        attempts++;
        assert.ok(timers.size > 0, 'observed live request timers');
        if (outcome === 'cancel') {
          caller.abort();
          signal.throwIfAborted();
        }
        if (outcome === 'failure') return new Response(null, {status: 403});
        if (outcome === 'retry' && attempts === 1) return new Response(null, {status: 503});
        return Response.json({choices: [{message: {content: 'ok'}}]});
      },
    });
    const answer = await requests.run(true, () => coach.ask({system: 'fixture', user: 'fixture'}));
    assert.equal(answer, ['failure', 'cancel'].includes(outcome) ? null : 'ok');
    assert.equal(attempts, outcome === 'retry' ? 2 : 1);
    // Node delivers async_hooks destroy notifications on the next event-loop turn.
    await nextTurn();
    assert.equal(timers.size, 0, `${outcome} left a timer holding the completed request scope`);
  }
});

test('the provider deadline covers a stalled response body and does not retry it', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const reading = Promise.withResolvers();
  const caller = new AbortController();
  let attempts = 0, providerSignal;
  const coach = createCoach({userId: null, env: {}, signal: caller.signal, maxRetries: 2,
    fetchImpl: async (_url, {signal}) => {
      attempts++;
      providerSignal = signal;
      return new Response(new ReadableStream({pull() { reading.resolve(); }}, {highWaterMark: 0}));
    },
  });
  const answer = coach.ask({system: 'fixture', user: 'fixture'});
  try {
    await Promise.race([reading.promise, answer.then(() => assert.fail('body was never read'))]);
    t.mock.timers.tick(COACH.TIMEOUT_MS);
    assert.equal(providerSignal.reason?.name, 'TimeoutError');
    assert.equal(await answer, null);
    assert.equal(attempts, 1);
  } finally { caller.abort(); }
});

test('short-lived coaches leave no extra enabled scopes after each morning report', async t => {
  const enabled = new Set();
  let observing = false;
  const originalRun = AsyncLocalStorage.prototype.run;
  const originalDisable = AsyncLocalStorage.prototype.disable;
  t.mock.method(AsyncLocalStorage.prototype, 'run', function (...args) {
    if (observing) enabled.add(this);
    return originalRun.apply(this, args);
  });
  t.mock.method(AsyncLocalStorage.prototype, 'disable', function () {
    enabled.delete(this);
    return originalDisable.call(this);
  });
  async function oneMorning() {
    const bound = await createCoach({userId: null, env: {},
      fetchImpl: async () => Response.json({choices: [{message: {content: 'fixture'}}]}),
    }).bindSnapshot();
    observing = true;
    try {
      assert.ok(bound.snapshotKey());
      assert.equal(await bound.ask({system: 'fixture', user: 'fixture'}), 'fixture');
    }
    finally { observing = false; }
  }
  await oneMorning();
  const first = enabled.size;
  for (let i = 0; i < 48; i++) await oneMorning();
  assert.equal(enabled.size, first, 'completed coach scopes accumulated across reports');
});

test('nested and overlapping coach snapshots preserve each caller’s tenant', async () => {
  const users = ['a', 'b'];
  let observe;
  const db = {raw: {async execute({args: [id]}) {
    await observe?.(id);
    return {rows: [{id, status: 'ACTIVE', lifecycle_generation: 1, timezone: 'UTC',
      auth_generation: 1, source_generation: 1, purge_generation: 0, pending_purge_count: 0}]};
  }}};
  const coaches = users.map(userId => createCoach({userId, db}));
  const bound = await Promise.all(coaches.map(coach => coach.bindSnapshot()));
  const keys = bound.map(coach => coach.snapshotKey());
  assert.notEqual(keys[0], keys[1]);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  let nested = false;
  observe = async id => {
    if (id === 'a') {
      assert.deepEqual(coaches.map(coach => coach.snapshotKey()), [keys[0], null]);
      await bound[1].assertSnapshot();
      assert.deepEqual(coaches.map(coach => coach.snapshotKey()), [keys[0], null]);
    } else if (!nested) {
      nested = true;
      assert.deepEqual(coaches.map(coach => coach.snapshotKey()), keys);
      entered();
      await gate;
      assert.deepEqual(coaches.map(coach => coach.snapshotKey()), keys);
    } else {
      assert.deepEqual(coaches.map(coach => coach.snapshotKey()), [null, keys[1]]);
    }
  };
  const first = bound[0].assertSnapshot();
  try {
    await Promise.race([ready, first]);
    await bound[1].assertSnapshot();
  } finally { release(); }
  await first;
  assert.deepEqual(coaches.map(coach => coach.snapshotKey()), [null, null]);
});
