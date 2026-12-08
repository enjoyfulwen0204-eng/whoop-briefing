import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {startAllocationSampler, summarizeLiveAllocations} from '../src/allocationSampler.js';
import {addDays} from '../src/time.js';

const source = new URL('../src/time.js', import.meta.url);
const lines = readFileSync(source, 'utf8').split('\n');
const lineNumber = lines.findIndex(line => line.startsWith('export function addDays('));
const columnNumber = lines[lineNumber].indexOf('(');
function node(bytes, url = '', line = -1, column = -1, children = []) {
  return {selfSize: bytes, children,
    callFrame: {url, lineNumber: line, columnNumber: column, functionName: 'sensitive_dynamic_display_name'}};
}

test('reports aggregate live self sizes at a verified code location and never forwards frame data', () => {
  const entry = (bytes, children) => node(bytes, source.href, lineNumber, columnNumber, children);
  const sample = {head: node(0, '', -1, -1, [
    entry(10, [node(22)]), entry(12, [node(4, 'data:text/javascript,sensitive')]),
    node(16, 'https://foreign.example/patient-secret'), node(7, source.href + '?secret=private'),
    node(3, 'node:internal/secret-from-a-fake-sourceURL'),
    node(5, new URL('../test/allocation-sampler.test.js', import.meta.url).href),
    node(8, new URL('../src/unknown-person-name.js', import.meta.url).href),
  ])};
  assert.deepEqual(summarizeLiveAllocations(sample), {
    sampledBytes: 87, callerAttributedBytes: 26, unattributedBytes: 39,
    sites: [{functionName: 'addDays', file: 'src/time.js', line: lineNumber + 1, bytes: 48}],
  });
});

test('returns the largest twenty combined sites without keeping rows from a previous profile', () => {
  const children = Array.from({length: 45}, (_, i) => node(i + 1, source.href, i, 0));
  const result = summarizeLiveAllocations({head: node(0, '', -1, -1, children)});
  assert.equal(result.sites.length, 20);
  assert.deepEqual(result.sites.map(row => row.bytes), Array.from({length: 20}, (_, i) => 45 - i));
  assert.equal(summarizeLiveAllocations({head: node(0)}).sampledBytes, 0);
});

test('a real local inspector session can report repeatedly and tear down without opening a port', async () => {
  const inspector = await import('node:inspector');
  const previousInspectorUrl = inspector.url();
  const lines = [];
  const sampler = startAllocationSampler({samplingInterval: 4096, logger: {info: line => lines.push(line)}});
  try {
    assert.equal(await sampler.ready, true);
    assert.deepEqual(JSON.parse(lines.shift()), {event: 'scheduler_sampling_state', active: 1, samplingIntervalBytes: 4096});
    const retained = Array.from({length: 24000}, (_, i) => ({date: addDays('2026-12-01', i)}));
    await Promise.all([sampler.collect(), sampler.collect()]);
    assert.equal(lines.length, 1);
    await sampler.collect();
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const record = JSON.parse(line);
      assert.equal(record.event, 'scheduler_live_allocations');
      assert.ok(record.sampledBytes > 0);
      assert.ok(record.sites.length > 0 && record.sites.length <= 20);
      assert.doesNotMatch(line, /2026-12-01|file:\/\/|\/Users\/|access_token/);
      assert.deepEqual(Object.keys(record.sites[0]).sort(), ['bytes', 'file', 'functionName', 'line']);
    }
    assert.equal(retained.length, 24000);
    assert.equal(inspector.url(), previousInspectorUrl);
  } finally {
    sampler.stop();
    sampler.stop();
  }
  await sampler.collect();
  assert.equal(lines.length, 2);
});
