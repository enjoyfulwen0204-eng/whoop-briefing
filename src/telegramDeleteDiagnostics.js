import {SEND_OUTCOME} from './sendOutcome.js';
// Only exact, known descriptions can yield a detailed reason. The ambiguous
// "can't be deleted" also covers permissions, so it cannot establish message age.
const descriptions = new Map([
  ['Bad Request: message to delete not found', 'DELETE_MESSAGE_NOT_FOUND'],
  ['Bad Request: message is too old', 'DELETE_MESSAGE_TOO_OLD'],
  ['Bad Request: message is too old to be deleted', 'DELETE_MESSAGE_TOO_OLD'],
  ["Bad Request: message can't be deleted", 'DELETE_MESSAGE_NOT_DELETABLE'],
  ["Bad Request: message can't be deleted for everyone", 'DELETE_MESSAGE_NOT_DELETABLE'],
  ['Bad Request: chat not found', 'DELETE_CHAT_NOT_FOUND'],
]);

export const deleteReasons = Object.freeze([...new Set([
  ...descriptions.values(), 'DELETE_FORBIDDEN', 'DELETE_UNAUTHORIZED', 'DELETE_RATE_LIMITED',
  'DELETE_PROVIDER_ERROR', 'DELETE_PROVIDER_REJECTED', 'DELETE_TIMEOUT', 'DELETE_NETWORK_ERROR',
  'DELETE_ACK_UNCONFIRMED', 'DELETE_INVALID_ID', 'DELETE_AUTHORITY_ENDED', 'DELETE_UNCLASSIFIED',
])]);

export function classifyDeleteRejection(description, status) {
  if (descriptions.has(description)) return descriptions.get(description);
  if (status === 403) return 'DELETE_FORBIDDEN';
  if (status === 401) return 'DELETE_UNAUTHORIZED';
  if (status === 429) return 'DELETE_RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'DELETE_PROVIDER_ERROR';
  return 'DELETE_PROVIDER_REJECTED';
}

export function deleteFailureReason(error) {
  if (deleteReasons.includes(error?.deleteReason)) return error.deleteReason;
  if (error?.code === 'STAGE7_DELETE_FENCED' || error?.sendStage === 'pre_send') return 'DELETE_AUTHORITY_ENDED';
  if (error?.message === 'TELEGRAM_DELETE_ID_INVALID') return 'DELETE_INVALID_ID';
  if (error?.message === 'TELEGRAM_DELETE_ACK_INVALID') return 'DELETE_ACK_UNCONFIRMED';
  if (['TimeoutError', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'SYNC_TIMEOUT'].includes(error?.networkCode)) return 'DELETE_TIMEOUT';
  if (error?.isNetwork) return 'DELETE_NETWORK_ERROR';
  if (error?.sendOutcome === SEND_OUTCOME.AMBIGUOUS) return 'DELETE_ACK_UNCONFIRMED';
  if (error?.status >= 400 && error?.status <= 599) return classifyDeleteRejection(null, error.status);
  return 'DELETE_UNCLASSIFIED';
}
