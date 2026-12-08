import {getHeapSpaceStatistics} from 'node:v8';
import {receiverScopeStatistics} from './receiverScopeLifetime.js';
import {formatterCacheSize} from './time.js';
import {transportStatistics} from './transportDiagnostics.js';

// Keep the original event shape for existing operators and dashboards. Both
// lines describe the same sample, taken after the phase's owned client closes.
export function recordRoundMemory(recentRequests, runtimeCounts) {
  try {
    const {heapUsed, external, rss, arrayBuffers} = process.memoryUsage();
    console.log(JSON.stringify({event: 'scheduler_round_memory', heapUsed, external, rss}));
    const spaces = {};
    for (const space of getHeapSpaceStatistics()) {
      spaces[space.space_name] = {
        used: space.space_used_size,
        allocated: space.space_size,
        physical: space.physical_space_size,
      };
    }
    const counts = runtimeCounts?.() ?? {};
    const runtime = {};
    for (const key of ['ownedDbClients', 'menuSeen', 'menuPending']) {
      if (Number.isSafeInteger(counts[key]) && counts[key] >= 0) runtime[key] = counts[key];
    }
    console.log(JSON.stringify({
      event: 'scheduler_memory_detail',
      uptimeSeconds: Math.floor(process.uptime()),
      heapUsed, external, rss, arrayBuffers, spaces, recentRequests,
      timezoneFormatters: formatterCacheSize(),
      ...receiverScopeStatistics(),
      ...runtime,
      ...transportStatistics(),
    }));
  } catch { /* Diagnostic failures cannot affect the phase response. */ }
}
