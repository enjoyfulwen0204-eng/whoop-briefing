import test from 'node:test';
import assert from 'node:assert/strict';
import {runDaily} from '../src/daily.js';
import {runWeekly} from '../src/weekly.js';
import {completedWeeks} from '../src/time.js';
import {reportFailureForTick} from '../src/index.js';
import {aggregateSyncOutcome} from '../src/syncResult.js';
import {recoveryFixture} from './round4Fixture.js';
import {makeDataset} from './fixtures.js';
import {fakeCoach} from './fakes.js';

const userId = 'synthetic';
const day = '2026-11-03';
const at = new Date(day + 'T00:00:00Z');
const key = {userId, reportType: 'daily', localDateKey: day};
const run = {...key, healthDate: day, status: 'AMBIGUOUS'};

function tickOutcome(daily) {
  return aggregateSyncOutcome([{outcome: 'COMPLETE_SUCCESS'}], {failed: Number(reportFailureForTick(daily).failed)});
}

async function fixture(t) {
  const {db} = await recoveryFixture(t);
  await db.createUser({id: userId, displayName: 'Fixture', timezone: 'Asia/Taipei', status: 'ACTIVE'});
  const generation = (await db.getUser(userId)).lifecycleGeneration;
  const data = makeDataset({now: at, wakeMinutesAgo: 45, days: 3, withNaps: false});
  const args = {db, userId, timezone: 'Asia/Taipei', now: at, presentationClock: () => at,
    coach: fakeCoach(), expectedLifecycleGeneration: generation,
    source: {poll: async () => data, history: async () => data},
    telegram: {send: async () => assert.fail('unexpected send')}};
  async function startClaim(start, ttlMs) {
    const claim = await db.claimReport({...key, ttlMs, now: start, expectedLifecycleGeneration: generation});
    assert.equal(claim.granted, true);
    assert.equal(await db.authorizeReportDelivery({...key, owner: claim.owner,
      expectedLifecycleGeneration: generation, now: start}), true);
    return claim;
  }
  return {db, args, startClaim};
}

test('the original ambiguous send is counted once and remains fenced on later ticks', async t => {
  const {db, args} = await fixture(t);
  let sends = 0;
  args.telegram.send = async () => { sends++; throw Error('synthetic transport uncertainty'); };
  const first = await runDaily(args);
  const again = await runDaily(args);
  assert.equal(first.status, 'delivery_ambiguous');
  assert.equal(again.status, 'delivery_ambiguous');
  assert.equal(first.newAmbiguity, true);
  assert.equal(again.newAmbiguity, false);
  assert.equal(sends, 1);
  assert.equal((await db.getClaim(userId, 'daily', day)).deliveryState, 'AMBIGUOUS');
  assert.equal((await db.recentRuns(userId)).filter(r => r.status === 'AMBIGUOUS').length, 1);
  assert.deepEqual(reportFailureForTick(first), {unsafe: true, failed: true});
  assert.deepEqual(reportFailureForTick(again), {unsafe: true, failed: false});
  for (const status of ['delivery_ambiguous', 'telegram_failed', 'claim_busy', 'claim_lost']) {
    assert.equal(reportFailureForTick(again, {status}).failed, true);
  }
});

test('expired interrupted sends are counted by one observer; active sends stay fenced', async t => {
  const {db, startClaim, args} = await fixture(t);
  const start = new Date(at.getTime() - 120_000);
  await startClaim(start, 60_000);
  const pending = await runDaily({...args, now: start, presentationClock: () => start});
  assert.equal(pending.status, 'delivery_ambiguous');
  assert.equal(tickOutcome(pending), 'PARTIAL');
  assert.equal((await db.recentRuns(userId)).length, 0);
  assert.equal(await db.getBriefingEvaluation(userId, 'daily'), null);
  const outcomes = await Promise.all([runDaily(args), runDaily(args)]);
  assert.deepEqual(outcomes.map(r => r.newAmbiguity).sort(), [false, true]);
  assert.deepEqual(outcomes.map(tickOutcome).sort(), ['COMPLETE_SUCCESS', 'PARTIAL']);
  assert.equal(tickOutcome(await runDaily(args)), 'COMPLETE_SUCCESS');
  assert.equal((await db.getClaim(userId, 'daily', day)).deliveryState, 'DELIVERY_STARTED');
  assert.equal((await db.recentRuns(userId)).length, 1);
});

test('an active delivery with no prior marker stays partial until its owner confirms delivery', async t => {
  const {db, startClaim, args} = await fixture(t);
  const claim = await startClaim(at, 60_000);
  assert.equal(tickOutcome(await runDaily(args)), 'PARTIAL');
  assert.equal(await db.markClaimSent({...key, owner: claim.owner, messageId: 42, now: at}), true);
  const confirmed = await runDaily(args);
  assert.equal(confirmed.status, 'already_sent');
  assert.equal(tickOutcome(confirmed), 'COMPLETE_SUCCESS');
  assert.equal((await db.recentRuns(userId)).length, 0);
});

test('an active claim with an existing ambiguity marker is already counted', async t => {
  const {db, args} = await fixture(t);
  let sends = 0;
  args.telegram.send = async () => { sends++; throw Error('fixture transport uncertainty'); };
  const first = await runDaily({...args, db: {...db, markClaimAmbiguous: async () => { throw Error('fixture write failed'); }}});
  assert.equal(tickOutcome(first), 'PARTIAL');
  assert.equal((await db.getClaim(userId, 'daily', day)).deliveryState, 'DELIVERY_STARTED');
  assert.equal(tickOutcome(await runDaily(args)), 'COMPLETE_SUCCESS');
  assert.equal((await db.recentRuns(userId)).length, 1);
  assert.equal(sends, 1);
});

test('existing v33 uncertainty survives later evaluations and independent occasions', async t => {
  const {db} = await fixture(t);
  const evaluation = {userId, reportType: 'daily', localDate: day, targetHealthDate: day};
  await db.recordBriefingEvaluation({...evaluation, outcome: 'FAILED', reason: 'delivery_ambiguous'});
  // A READY or WAITING evaluation can run before the next claim lookup.
  await db.recordBriefingEvaluation({...evaluation, outcome: 'READY', reason: 'MORNING_SYNC_PENDING'});
  assert.equal((await db.getBriefingEvaluation(userId, 'daily')).outcome, 'READY');
  assert.equal((await db.recentRuns(userId)).filter(r => r.status === 'AMBIGUOUS').length, 1);
  assert.equal(await db.recordRun(run), false);
  const nextDay = '2026-11-04';
  assert.equal(await db.recordRun({...run, healthDate: nextDay, localDateKey: nextDay}), true);
  assert.equal(await db.recordRun({...run, healthDate: nextDay, localDateKey: nextDay}), false);
  await db.createUser({id: 'other', displayName: 'Fixture', timezone: 'Asia/Taipei', status: 'ACTIVE'});
  assert.equal(await db.recordRun({...run, userId: 'other'}), true);
});

test('a marker storage error remains a failure and the next observation can recover it', async t => {
  const {db, args, startClaim} = await fixture(t);
  await startClaim(new Date(at.getTime() - 120_000), 60_000);
  const failure = await runDaily({...args, db: {...db, recordRun: async () => { throw Error('fixture DB unavailable'); }}});
  assert.equal(failure.status, 'delivery_ambiguous');
  assert.equal(reportFailureForTick(failure).failed, true);
  assert.equal(await db.getBriefingEvaluation(userId, 'daily'), null);
  assert.equal((await runDaily(args)).newAmbiguity, true);
  assert.equal((await runDaily(args)).newAmbiguity, false);
});

test('a repeated daily ambiguity cannot mask another report or sync failure', () => {
  const daily = {status: 'delivery_ambiguous', newAmbiguity: false};
  const summary = (weekly, syncOutcome) => aggregateSyncOutcome([{outcome: syncOutcome}],
    {failed: Number(reportFailureForTick(daily, weekly).failed)});
  assert.equal(summary(null, 'COMPLETE_SUCCESS'), 'COMPLETE_SUCCESS');
  assert.equal(summary({status: 'telegram_failed'}, 'COMPLETE_SUCCESS'), 'PARTIAL');
  assert.equal(summary(null, 'PARTIAL'), 'PARTIAL');
  assert.equal(summary(null, 'REQUIRED_RESOURCE_FAILED'), 'REQUIRED_RESOURCE_FAILED');
});

test('a stopped weekly delivery counts once after expiration and cannot send again', async t => {
  const {db, args} = await fixture(t);
  const now = new Date('2026-11-03T06:00:00Z');
  const reportType = 'weekly';
  const localDateKey = completedWeeks(now, args.timezone).last.key;
  const claimKey = {userId, reportType, localDateKey, expectedLifecycleGeneration: args.expectedLifecycleGeneration};
  const claim = await db.claimReport({...claimKey, now, ttlMs: 60_000});
  assert.equal(claim.granted, true);
  assert.equal(await db.authorizeReportDelivery({...claimKey, now, owner: claim.owner}), true);

  const active = await runWeekly({...args, now});
  assert.equal(active.newAmbiguity, null);
  assert.equal(reportFailureForTick(null, active).failed, true);
  assert.equal((await db.recentRuns(userId)).length, 0);

  const expired = new Date(now.getTime() + 120_000);
  const outcomes = await Promise.all([runWeekly({...args, now: expired}), runWeekly({...args, now: expired})]);
  assert.deepEqual(outcomes.map(r => r.newAmbiguity).sort(), [false, true]);
  assert.ok(outcomes.every(r => r.status === 'delivery_ambiguous' && r.retryable === false));
  for (const result of outcomes) assert.deepEqual(reportFailureForTick(null, result), {unsafe: true, failed: result.newAmbiguity});
  assert.equal((await db.recentRuns(userId)).filter(r => r.status === 'AMBIGUOUS').length, 1);
  assert.equal((await db.getClaim(userId, reportType, localDateKey)).deliveryState, 'DELIVERY_STARTED');
});
