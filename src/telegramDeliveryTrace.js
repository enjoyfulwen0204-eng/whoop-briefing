import {randomUUID} from 'node:crypto';
import {log} from './logger.js';

const transportCodes=new Set(['ECONNRESET','ECONNREFUSED','ENOTFOUND','ETIMEDOUT','EAI_AGAIN',
 'EPIPE','ABORT_ERR','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);
export function telegramDeliveryTrace(kind){
 const attemptId=randomUUID(),started=performance.now();
 return Object.freeze({step});
 function step(name,{status,error,outcome}={}){
  const value=error?.cause?.code??error?.code;
  const code=transportCodes.has(value)?value
   :error?.name==='AbortError'||error?.name==='TimeoutError'?'TIMEOUT':undefined;
  log.info('telegram_delivery_'+name,{attempt_id:attemptId,class:kind,duration_ms:Math.floor(performance.now()-started),
   ...(Number.isInteger(status)&&status>=100&&status<=599?{http_status:status}:{}),error_code:code,outcome});
 }
}
export async function traceTelegramReceipt(trace,work,outcome='DELIVERED'){
 trace.step('receipt_start',{outcome});
 try{
  const result=await work();
  trace.step(result===false?'receipt_noop':'receipt_written',{outcome});
  return result;
 }catch(error){trace.step('receipt_failed',{error,outcome});throw error;}
}
