import {createHmac,timingSafeEqual} from 'node:crypto';
import {configurationProof} from './phase4ExecutionStore.js';
import {RELEASE_SHA_RE,runningReleaseSha} from './phase4Release.js';

export const RELEASE_ATTESTATION_PATH='/internal/release/attestation';
const FRESHNESS_MS=30_000,FUTURE_MS=5_000,WINDOW_MS=60_000,MAX_REQUESTS=4;
const SECRET_RE=/^[a-f0-9]{64}$/;
const SERVICE_RE=/^srv-[a-z0-9]+$/;
const NONCE_RE=/^[a-f0-9]{32}$/;
const TIMESTAMP_RE=/^\d{13}$/;
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
export function signReleaseAttestation(key,{serviceId,sha,timestamp,nonce}){
 return createHmac('sha256',Buffer.from(key,'hex'))
  .update(['whoop-release-attestation-v1','POST',RELEASE_ATTESTATION_PATH,serviceId,sha,timestamp,nonce].join('\n'))
  .digest('hex');
}

export function createReleaseAttestation({environment,keys,config,now=Date.now,readHead=runningReleaseSha,proofFor=configurationProof}){
 const key=environment.WHOOP_RELEASE_ATTESTATION_KEY,serviceId=environment.RENDER_SERVICE_ID;
 if(!matches(SECRET_RE,key)||!matches(SERVICE_RE,serviceId))return null;
 const used=new Map();
 return req=>{
  const failure=status=>({status,body:{ok:false}});
  const h=req.headers??{};
  if(req.method!=='POST'||req.url!==RELEASE_ATTESTATION_PATH||h['transfer-encoding']
    ||(h['content-length']!==undefined&&h['content-length']!=='0'))return failure(400);
  const sha=h['x-release-sha'],timestamp=h['x-release-timestamp'],nonce=h['x-release-nonce'],signature=h['x-release-signature'];
  const at=now();
  if(!matches(RELEASE_SHA_RE,sha)||!matches(TIMESTAMP_RE,timestamp)||!matches(NONCE_RE,nonce)||!matches(SECRET_RE,signature)
    ||Number(timestamp)<at-FRESHNESS_MS||Number(timestamp)>at+FUTURE_MS)return failure(403);
  const expected=signReleaseAttestation(key,{serviceId,sha,timestamp,nonce});
  if(!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex')))return failure(403);
  // Only authorized requests count, so invalid requests cannot fill the replay cache.
  for(const [id,acceptedAt] of used)if(acceptedAt+WINDOW_MS<=at)used.delete(id);
  if(used.has(nonce))return failure(409);
  if(used.size>=MAX_REQUESTS)return failure(429);
  used.set(nonce,at);
  try{
   if(environment.RENDER_GIT_COMMIT!==sha||environment.PHASE4_RELEASE_SHA!==sha
      ||readHead(environment)!==sha)return failure(409);
   const proof=proofFor(keys,config,environment,sha);
   if(!matches(SECRET_RE,proof))return failure(503);
   return {status:200,body:{ok:true,serviceId,sha,proof}};
  }catch{return failure(503);}
 };
}
