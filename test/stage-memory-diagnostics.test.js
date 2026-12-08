import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createWebhookHourCounter, measureMemoryStage, webhookHours} from '../src/stageMemoryDiagnostics.js';
import {runCompanionStep} from '../src/companionStep.js';
import {createWebhookHandler} from '../src/bot/webhook.js';
import {createWhoopWebhookIngest} from '../src/whoopWebhookIngest.js';
import {computeWhoopSignature, WHOOP_TIMESTAMP_HEADER, WHOOP_SIGNATURE_HEADER} from '../src/whoopWebhookAuth.js';
import {createBriefingEndpoint} from '../src/briefingEndpoint.js';
import {BRIEFING_TRIGGER, signTriggerRequest} from '../src/briefingTriggerAuth.js';
import {COMPANION_PATH, COMPANION_KIND, EXTRAS_PATH, EXTRAS_KIND} from '../src/companionService.js';

test('completed webhook hours include retries, startup coverage and empty gaps with bounded output', () => {
  const hour = 3_600_000;
  let now = 123;
  const rows = [];
  const counter = createWebhookHourCounter({now: () => now, emit: row => rows.push(row)});
  counter.countTelegram(); counter.countTelegram(); counter.countWhoop();
  now = hour; counter.flush(); counter.flush();
  now = 25 * hour; counter.countTelegram();
  now += hour; counter.flush();
  assert.deepEqual(rows.map(row =>
    [row.hourStartMs / hour, row.hourEndMs / hour, row.observedFromMs, row.telegram, row.whoop]), [
    [0, 1, 123, 2, 1], [1, 2, hour, 0, 0], [2, 25, 2 * hour, 0, 0],
    [25, 26, 25 * hour, 1, 0],
  ]);
});

test('new stage measurements pair by invocation on errors and overlap using only fixed stages and numbers', async t => {
  const rows = [];
  t.mock.method(console, 'log', line => {
    const row = JSON.parse(line);
    if (row.event === 'scheduler_stage_heap') rows.push(row);
  });
  const error = new Error('synthetic private contents');
  await measureMemoryStage('sync', async () => {
    await assert.rejects(measureMemoryStage('morning_report', () => { throw error; }), e => e === error);
    assert.equal(await measureMemoryStage(error.message, () => 6), 6);
  });
  const steps = {timed_energy: 'timed_energy', daily: 'journal_card', family_daily: 'family_daily',
    brief_update: 'morning_update', no_sleep: 'morning_no_sleep'};
  for (const step of Object.keys(steps)) {
    await runCompanionStep({db: {}, keys: {lookup: () => 'private'}, userId: 'synthetic-user',
      step, run: () => ({status: 'NOT_DUE'})});
  }
  assert.deepEqual(rows.slice(0, 4).map(r => [r.stage, r.before]), [
    ['sync', 1], ['morning_report', 1], ['morning_report', 0], ['sync', 0],
  ]);
  assert.deepEqual(rows.filter(r => r.before).map(r => r.stage), ['sync', 'morning_report', ...Object.values(steps)]);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ['before', 'event', 'heapUsed', 'sample', 'stage']);
    assert.ok(Number.isSafeInteger(r.heapUsed) && r.heapUsed > 0);
    assert.deepEqual(rows.filter(other => other.sample === r.sample).map(other => other.before), [1, 0]);
  }
});

test('signed scheduler measures each newly executed phase once, even on exception', async t => {
  const rows = [];
  t.mock.method(console, 'log', line => {
    const row = JSON.parse(line);
    if (row.event === 'scheduler_stage_heap') rows.push([row.stage, row.before]);
  });
  const secret = 'synthetic-test-endpoint-only'.repeat(2);
  const success = () => ({status: 200, body: {ok: true}});
  const endpoint = createBriefingEndpoint({secret, runPhase: success, runCompanion: success,
    runExtras: () => { throw Error('synthetic-request'); }});
  const inputs = [
    [BRIEFING_TRIGGER.PATH, {phase: 'SYNC'}, 'sync', 200],
    [COMPANION_PATH, {kind: COMPANION_KIND}, 'companion', 200],
    [EXTRAS_PATH, {kind: EXTRAS_KIND}, 'extras', 503],
  ];
  for (const [path, phase, label, status] of inputs) {
    const requestId = 'synthetic-privacy-test-' + label;
    const body = JSON.stringify({...phase, requestId, releaseSha: 'a'.repeat(40),
      configProof: 'b'.repeat(64), triggerSource: 'cloudflare', executionMode: 'OFF'});
    const args = {timestamp: String(Date.now()), requestId, method: 'POST', path, body};
    const req = {url: path, method: 'POST', headers: {'content-type': 'application/json',
      'x-briefing-timestamp': args.timestamp, 'x-briefing-request-id': requestId,
      'x-briefing-signature': signTriggerRequest(args, secret)}};
    assert.equal((await endpoint(req, body)).status, status);
    if (status === 200) assert.equal((await endpoint(req, body)).status, status);
  }
  assert.deepEqual(rows, inputs.flatMap(([, , label]) => [[label, 1], [label, 0]]));
});

test('webhook counts use authenticated attempts, without retaining an update, payload or identifier', async t => {
  const telegram = t.mock.method(webhookHours, 'countTelegram', () => {});
  const whoop = t.mock.method(webhookHours, 'countWhoop', () => {});
  const secret = 'synthetic-secret';
  const handler = createWebhookHandler({secret, processUpdate: () => assert.fail(), webhookPath: '/test-telegram'});
  for (const token of ['incorrect', secret]) {
    const req = Object.assign(Readable.from([Buffer.from('invalid synthetic body')]), {
      method: 'POST', url: '/test-telegram', headers: {'x-telegram-bot-api-secret-token': token},
    });
    await handler(req, {writeHead() {}, end() {}});
  }
  const timestamp = String(Date.now());
  const rawBody = 'invalid synthetic body';
  const ingest = createWhoopWebhookIngest({db: {}, clientSecret: secret});
  for (const signature of ['invalid', computeWhoopSignature(timestamp, rawBody, secret)]) {
    await ingest({headers: {
      [WHOOP_SIGNATURE_HEADER]: signature, [WHOOP_TIMESTAMP_HEADER]: timestamp,
    }, rawBody});
  }
  for (const spy of [telegram, whoop]) {
    assert.equal(spy.mock.callCount(), 1);
    assert.deepEqual(spy.mock.calls[0].arguments, []);
  }
});
