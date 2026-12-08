import { channel } from 'node:diagnostics_channel';
import { getActiveResourcesInfo } from 'node:process';
import { RECOVERY_PRODUCTION_HOST } from './recoveryPolicy.js';

const tursoOrigin = 'https://' + RECOVERY_PRODUCTION_HOST;
let started = false;
let httpSockets = 0, tursoSockets = 0, httpRequests = 0;
let pipelineRequests = 0, cursorRequests = 0, pendingBatons = 0;
const observedSockets = new WeakSet();
const observedRequests = new WeakMap();
const HTTP = 0, PIPELINE = 1, CURSOR = 2;

// These callbacks never capture the socket, a request, or its execution context.
function httpSocketClosed() {
  observedSockets.delete(this);
  httpSockets--;
}
function tursoSocketClosed() {
  httpSocketClosed.call(this);
  tursoSockets--;
}
function connected({ socket, connectParams }) {
  if (!socket || socket.destroyed || observedSockets.has(socket)) return;
  observedSockets.add(socket);
  httpSockets++;
  if (connectParams?.hostname === RECOVERY_PRODUCTION_HOST) {
    tursoSockets++;
    socket.once('close', tursoSocketClosed);
  } else {
    socket.once('close', httpSocketClosed);
  }
}
function requestStarted({ request }) {
  if (!request || observedRequests.has(request)) return;
  let kind = HTTP;
  const origin = typeof request.origin === 'string' ? request.origin : request.origin?.origin;
  if (origin === tursoOrigin) {
    switch (request.path) {
      case '/v2/pipeline': case '/v3/pipeline': case '/v3-protobuf/pipeline':
        kind = PIPELINE; pipelineRequests++; break;
      case '/v3/cursor': case '/v3-protobuf/cursor':
        kind = CURSOR; cursorRequests++; break;
    }
  }
  httpRequests++;
  observedRequests.set(request, kind);
}
function requestFinished({ request }) {
  const kind = observedRequests.get(request);
  if (kind === undefined) return;
  observedRequests.delete(request);
  httpRequests--;
  if (kind === PIPELINE) pipelineRequests--;
  if (kind === CURSOR) cursorRequests--;
}

// One subscription per process, installed before the business runtime opens its first DB.
export function startTransportDiagnostics() {
  if (started) return;
  channel('undici:client:connected').subscribe(connected);
  channel('undici:request:create').subscribe(requestStarted);
  channel('undici:request:trailers').subscribe(requestFinished);
  channel('undici:request:error').subscribe(requestFinished);
  started = true;
}

// Counts nonempty entries in the DB's existing pending-stream maps, never their keys.
export function notePendingHranaBaton(delta) {
  pendingBatons += delta;
}

export function transportStatistics() {
  let tcpSockets = 0;
  for (const resource of getActiveResourcesInfo()) if (resource === 'TCPSocketWrap') tcpSockets++;
  return {
    undiciMonitoringActive: Number(started),
    undiciOpenSockets: httpSockets,
    tursoUndiciOpenSockets: tursoSockets,
    referencedTcpSocketHandles: tcpSockets,
    undiciInflightRequests: httpRequests,
    tursoInflightPipelines: pipelineRequests,
    tursoInflightCursorRequests: cursorRequests,
    hranaPendingBatons: pendingBatons,
    // The installed SDK keeps its streams and cursors in JS private fields.
    // An idle server-side stream can have zero in-flight HTTP requests.
    sdkOpenStreamCursorGaugesAvailable: 0,
  };
}
