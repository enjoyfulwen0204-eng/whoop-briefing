import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { RECOVERY_PRODUCTION_HOST } from '../src/recoveryPolicy.js';
import { startTransportDiagnostics, transportStatistics } from '../src/transportDiagnostics.js';
import { createTelegramApi } from '../src/bot/api.js';
import { deleteFailureReason } from '../src/telegramDeleteDiagnostics.js';
import { operationalLogFields } from '../src/logger.js';

test('Undici gauges release completed, errored and closed transports without inspecting payloads', () => {
  startTransportDiagnostics();
  startTransportDiagnostics();
  const publish = (name, data) => channel('undici:' + name).publish(data);
  const socket = new EventEmitter();
  const forbidden = () => assert.fail('diagnostics must not read payloads, secrets, or headers');
  const request = { origin: 'https://' + RECOVERY_PRODUCTION_HOST, path: '/v3-protobuf/cursor',
    get body() { return forbidden(); }, get headers() { return forbidden(); } };
  const baseline = transportStatistics();
  publish('client:connected', {socket,connectParams:{hostname:RECOVERY_PRODUCTION_HOST}});
  publish('request:create', {request});
  const open = transportStatistics();
  assert.equal(open.tursoUndiciOpenSockets, baseline.tursoUndiciOpenSockets + 1);
  assert.equal(open.undiciOpenSockets, baseline.undiciOpenSockets + 1);
  assert.equal(open.undiciInflightRequests, baseline.undiciInflightRequests + 1);
  assert.equal(open.tursoInflightCursorRequests, baseline.tursoInflightCursorRequests + 1);
  assert.equal(open.tursoInflightPipelines, baseline.tursoInflightPipelines);
  publish('request:error', {request});
  publish('request:trailers', {request});
  const pipeline = {origin:request.origin, path:'/v2/pipeline'};
  publish('request:create', {request:pipeline});
  assert.equal(transportStatistics().tursoInflightPipelines, baseline.tursoInflightPipelines + 1);
  publish('request:trailers', {request:pipeline});
  socket.emit('close');
  const end = transportStatistics();
  for (const field of ['undiciOpenSockets','tursoUndiciOpenSockets','undiciInflightRequests','tursoInflightCursorRequests','tursoInflightPipelines']) {
    assert.equal(end[field], baseline[field]);
  }
  assert.equal(end.sdkOpenStreamCursorGaugesAvailable, 0);
  assert.ok(Object.values(end).every(Number.isSafeInteger));
  assert.equal(socket.listenerCount('close'),0);
});

test('delete failures emit only closed category codes and do not infer message age', async () => {
  for (const [status,description,reason] of [
    [400, 'Bad Request: message to delete not found', 'DELETE_MESSAGE_NOT_FOUND'],
    [400, 'Bad Request: message is too old', 'DELETE_MESSAGE_TOO_OLD'],
    [400, "Bad Request: message can't be deleted", 'DELETE_MESSAGE_NOT_DELETABLE'],
    [400, 'arbitrary-private-description-12345', 'DELETE_PROVIDER_REJECTED'],
    [429, 'arbitrary-private-description-12345', 'DELETE_RATE_LIMITED'],
  ]) {
    const api = createTelegramApi({botToken:'local',fetchImpl:async()=>Response.json({
      ok:false,error_code:status,description,
    },{status})});
    await assert.rejects(() => api.deleteMessage('123',4), error => {
      assert.equal(deleteFailureReason(error),reason);
      assert.equal(error.message,reason);
      assert.deepEqual(operationalLogFields({reason}),{reason});
      return true;
    });
  }
  assert.equal(deleteFailureReason({networkCode:'ETIMEDOUT',isNetwork:true}),'DELETE_TIMEOUT');
  assert.equal(deleteFailureReason({deleteReason:'arbitrary-private-description-12345'}),'DELETE_UNCLASSIFIED');
});
