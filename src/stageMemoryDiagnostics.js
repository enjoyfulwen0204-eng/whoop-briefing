// Only these static labels reach the diagnostic sink. Nothing from a request,
// result, account, provider or error is passed to it.
const measuredStages = new Set([
  'sync', 'companion', 'extras', 'morning_report', 'morning_update',
  'morning_no_sleep', 'timed_energy', 'journal_card', 'journal_expiry', 'family_daily',
]);
let sequence = 0;

function write(row) {
  try { console.log(JSON.stringify(row)); } catch { /* Diagnostics are best effort. */ }
}

export function beginMemoryStage(stage) {
  if (!measuredStages.has(stage)) return 0;
  try {
    const sample = ++sequence;
    write({event: 'scheduler_stage_heap', stage, sample, before: 1, heapUsed: process.memoryUsage().heapUsed});
    return sample;
  } catch { return 0; }
}

export function endMemoryStage(stage, sample) {
  if (!sample || !measuredStages.has(stage)) return;
  try {
    write({event: 'scheduler_stage_heap', stage, sample, before: 0, heapUsed: process.memoryUsage().heapUsed});
  } catch { /* An observation must not interrupt the scheduler. */ }
}

export async function measureMemoryStage(stage, run) {
  const sample = beginMemoryStage(stage);
  try { return await run(); }
  finally { endMemoryStage(stage, sample); }
}

const HOUR = 3_600_000;
const hourStart = ms => Math.floor(ms / HOUR) * HOUR;

// Authenticated provider requests include redeliveries. Emit completed UTC
// wall-clock hours on the next webhook or signed scheduler run. Empty spans
// are encoded as one range even if the process was suspended for a long time.
export function createWebhookHourCounter({now = Date.now, emit = write} = {}) {
  let observedFrom = now();
  let start = hourStart(observedFrom);
  let telegram = 0, whoop = 0;

  function flush() {
    const next = hourStart(now());
    if (next <= start) return;
    const end = start + HOUR;
    const row = {event: 'webhook_hour_counts', hourStartMs: start, hourEndMs: end,
      observedFromMs: observedFrom, telegram, whoop};
    start = observedFrom = next;
    telegram = whoop = 0;
    try {
      emit(row);
      if (end < next) emit({event: 'webhook_hour_counts', hourStartMs: end, hourEndMs: next,
        observedFromMs: end, telegram: 0, whoop: 0});
    } catch { /* Keep the next hour independent of the diagnostic sink. */ }
  }

  return {
    flush,
    countTelegram() { flush(); telegram++; },
    countWhoop() { flush(); whoop++; },
  };
}

export const webhookHours = createWebhookHourCounter();
