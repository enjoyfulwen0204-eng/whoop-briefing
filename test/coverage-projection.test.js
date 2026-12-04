import test from 'node:test';
import assert from 'node:assert/strict';
import {syntheticStage7V33Fixture} from './stage7-v33-fixture.js';

test('main sleep date projection matches full coverage and preserves tenant and nap boundaries', async t => {
  const {db} = await syntheticStage7V33Fixture(t);
  const latest = uid => db.coverage(uid, {latestMainSleepOnly: true});
  assert.deepEqual(await latest('a'), {last_date: null});

  async function sleep(uid, id, date, nap, score) {
    await db.raw.execute({
      sql: 'INSERT INTO whoop_sleeps(user_id,id,health_date,nap,score_state,synced_at) VALUES(?,?,?,?,?,?)',
      args: [uid, id, date, nap, score, '2026-09-20T00:00:00Z'],
    });
  }
  await sleep('a', 'nap', '2026-09-20', 1, 'SCORED');
  await sleep('b', 'main', '2026-09-21', 0, 'SCORED');
  await sleep('a', 'undated', null, 0, 'SCORED');
  assert.deepEqual(await latest('a'), {last_date: null});
  await sleep('a', 'first', '2026-09-17', 0, 'SCORED');
  await sleep('a', 'pending', '2026-09-18', 0, 'PENDING_SCORE');

  const full = await db.coverage('a');
  assert.deepEqual(full, {
    main_sleeps: 3, naps: 1, first_date: '2026-09-17', last_date: '2026-09-18',
    recoveries: 0, scored_recoveries: 0, cycles: 0, workouts: 0, unscored_sleeps: 1,
  });
  assert.deepEqual(await latest('a'), {last_date: full.last_date});
  assert.deepEqual(await latest('b'), {last_date: '2026-09-21'});
});
