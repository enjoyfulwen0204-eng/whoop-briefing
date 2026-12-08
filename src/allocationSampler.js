import {Session} from 'node:inspector/promises';
import {readFileSync, realpathSync, statSync} from 'node:fs';
import {relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const codeRoot = fileURLToPath(new URL('../', import.meta.url));
const reportEveryMs = 6 * 60 * 60 * 1000;
const intervalBytes = 128 * 1024;
const maxSites = 20;

// Resolve against code shipped with this process. A script URL, function display
// name or sourceURL from user-created/evaluated code is not safe log metadata.
function resolveFile(url, builtins) {
  if (url.startsWith('node:')) {
    return Object.hasOwn(builtins, url.slice(5)) ? url : null;
  }
  if (!url.startsWith('file://') || /[?#]/.test(url)) return null;
  try {
    const path = fileURLToPath(url);
    const file = relative(codeRoot, path);
    if (!/^(src|node_modules)\/[a-zA-Z0-9_@/.+-]+\.[cm]?js$/.test(file)) return null;
    if (relative(codeRoot, realpathSync(path)).split(sep).join('/') !== file) return null;
    return file;
  } catch {
    return null;
  }
}

function staticFunction(site, builtins) {
  // Derive the name from the source declaration at the CDP function position.
  // Never forward the profiler's functionName (which JS can freely set).
  let source;
  if (site.file.startsWith('node:')) {
    source = builtins[site.file.slice(5)];
  } else {
    const path = resolve(codeRoot, site.file);
    if (statSync(path).size > 512 * 1024) return '(anonymous)';
    source = readFileSync(path, 'utf8');
  }
  let start = 0;
  for (let line = 1; line < site.line; line++) {
    start = source.indexOf('\n', start) + 1;
    if (start === 0) return '(anonymous)';
  }
  // CDP points at the opening parenthesis for named functions and methods,
  // and at the start of the parameter list for arrow functions.
  const position = start + site.column;
  const prefix = source.slice(Math.max(start, position - 180), position);
  const declaration = prefix.match(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*$/)
    ?? prefix.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?$/)
    ?? prefix.match(/(?:^|[{},;])\s*(?:(?:static|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*$/);
  if (declaration && !['if', 'for', 'while', 'switch', 'catch', 'function', 'return'].includes(declaration[1])) {
    return declaration[1];
  }
  return '(anonymous)';
}

export function summarizeLiveAllocations(profile) {
  // Node exposes its embedded sources here, including internal fetch/streams.
  // If a Node version removes this accessor, application frames still work.
  let builtins = {};
  try { builtins = process.binding('natives'); } catch {}
  const files = new Map();
  const locations = new Map();
  const stack = [{node: profile.head, caller: null}];
  let sampledBytes = 0, callerAttributedBytes = 0, unattributedBytes = 0;
  while (stack.length) {
    const {node, caller} = stack.pop();
    const frame = node.callFrame;
    const url = frame.url;
    let file = files.get(url);
    if (file === undefined) {
      file = resolveFile(url, builtins);
      files.set(url, file);
    }
    const located = file && Number.isSafeInteger(frame.lineNumber) && frame.lineNumber >= 0
      && Number.isSafeInteger(frame.columnNumber) && frame.columnNumber >= 0;
    const site = located ? {file, line: frame.lineNumber + 1, column: frame.columnNumber} : caller;
    if (node.selfSize > 0) {
      sampledBytes += node.selfSize;
      if (site) {
        const key = site.file + ':' + site.line + ':' + site.column;
        const existing = locations.get(key);
        if (existing) existing.bytes += node.selfSize;
        else locations.set(key, {...site, bytes: node.selfSize});
        if (!located) callerAttributedBytes += node.selfSize;
      } else {
        unattributedBytes += node.selfSize;
      }
    }
    for (const child of node.children) stack.push({node: child, caller: site});
  }
  const largest = [...locations.values()].sort((a, b) => b.bytes - a.bytes).slice(0, maxSites);
  const sites = largest.map(site => {
    let functionName = '(anonymous)';
    try { functionName = staticFunction(site, builtins); } catch {}
    return {functionName, file: site.file, line: site.line, bytes: site.bytes};
  });
  return {sampledBytes, unattributedBytes, callerAttributedBytes, sites};
}

export function startAllocationSampler({
  logger = console, intervalMs = reportEveryMs, samplingInterval = intervalBytes,
} = {}) {
  const session = new Session();
  let timer, pending;
  let stopped = false;
  function write(event) {
    try { logger.info(JSON.stringify(event)); } catch {}
  }
  function stop() {
    stopped = true;
    clearInterval(timer);
    try { session.disconnect(); } catch {}
  }
  const ready = (async () => {
    try {
      session.connect();  // local session, no TCP inspector listener
      await session.post('HeapProfiler.startSampling', {
        samplingInterval, includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false,
      });
      if (stopped) return false;
      timer = setInterval(collect, intervalMs);
      timer.unref();
      write({event: 'scheduler_sampling_state', active: 1, samplingIntervalBytes: samplingInterval});
      return true;
    } catch {
      if (!stopped) write({event: 'scheduler_sampling_error', stage: 1});
      stop();
      return false;
    }
  })();
  async function readProfile() {
    if (!await ready || stopped) return;
    try {
      const {profile} = await session.post('HeapProfiler.getSamplingProfile');
      if (!stopped) write({event: 'scheduler_live_allocations', uptimeSeconds: Math.floor(process.uptime()),
        ...summarizeLiveAllocations(profile)});
    } catch {
      if (!stopped) write({event: 'scheduler_sampling_error', stage: 2});
    }
  }
  function collect() {
    if (!pending) pending = readProfile().finally(() => { pending = undefined; });
    return pending;
  }
  return {ready, collect, stop};
}
