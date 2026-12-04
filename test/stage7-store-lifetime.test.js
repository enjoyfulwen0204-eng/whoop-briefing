import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';

test('Stage 7 creates its stores once on first use, after admission, for each runtime', async t => {
  const {db, keys} = await syntheticStage7V33Fixture(t);
  const runtimeUrl = new URL('../src/stage7Runtime.js?observe-store-creation', import.meta.url).href;
  const originalUrl = new URL('../src/phase4Repositories.js', import.meta.url).href;
  const compositionUrl = new URL('../src/stage7Composition.js', import.meta.url).href;
  const probeUrl = 'data:text/javascript,' + encodeURIComponent(`
    import {composePhase4Stores as compose} from ${JSON.stringify(originalUrl)};
    import {createStage7Composition as createCompanion} from ${JSON.stringify(compositionUrl)};
    export const probe = {attempts: 0, failNext: false, stores: [], views: []};
    export function composePhase4Stores(core) {
      probe.attempts++;
      if (probe.failNext) { probe.failNext = false; throw Error('fixture constructor failed'); }
      const stores = compose(core);
      probe.stores.push(stores);
      return stores;
    }
    export function createStage7Composition(options) {
      probe.views.push(options.stores);
      return createCompanion(options);
    }
  `);
  const hooks = registerHooks({resolve(specifier, context, next) {
    if (context.parentURL === runtimeUrl && ['./phase4Repositories.js', './stage7Composition.js'].includes(specifier)) {
      return {url: probeUrl, shortCircuit: true};
    }
    return next(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const {probe} = await import(probeUrl);
  const {createStage7Runtime} = await import(runtimeUrl);
  const options = {db, keys, env: {}, environment: {STAGE7_COMPANION: 'on',
    STAGE7_COMPANION_USER_IDS: 'a', PHASE4_BETA_PILOT_USER_ID: 'a'}};
  await assert.rejects(createStage7Runtime({...options, admission: {}}));
  const first = await createStage7Runtime(options);
  const second = await createStage7Runtime(options);
  assert.equal(probe.views.length, 2);
  assert.ok(probe.views.every(Object.isFrozen));
  assert.equal(probe.attempts, 0);

  const facts = (runtime, userId) => runtime.companion.ownFacts({control: {userId}});
  probe.failNext = true;
  await assert.rejects(facts(first, 'a'), /fixture constructor failed/);
  assert.deepEqual(await Promise.all([facts(first, 'a'), facts(first, 'b')]), [[], []]);
  assert.equal(probe.attempts, 2);
  assert.deepEqual(await facts(second, 'a'), []);
  assert.equal(probe.attempts, 3);

  const [left, right] = probe.stores;
  assert.ok(Object.isFrozen(left) && Object.isFrozen(right));
  for (const name of ['withContext', 'assertCurrent', 'root', 'journal', 'privacy', 'readArtifact',
    'insights', 'betaSummary', 'captureControl', 'messages', 'slots', 'transport']) {
    assert.ok(Object.hasOwn(left, name), name);
    assert.equal(probe.views[0][name], left[name], name);
    assert.equal(probe.views[1][name], right[name], name);
  }
  assert.notEqual(left.journal, right.journal);
  await left.withContext('a', {executionMode: 'SHADOW'}, async context => {
    await left.assertCurrent(context);
    await assert.rejects(right.assertCurrent(context), /PHASE4_SERVER_CONTEXT_REQUIRED/);
  });
});
