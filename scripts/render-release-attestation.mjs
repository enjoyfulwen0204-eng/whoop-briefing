import {execFileSync,spawnSync} from 'node:child_process';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {RELEASE_ATTESTATION_PATH,signReleaseAttestation} from '../src/releaseAttestation.js';
import {requireReleaseSha} from '../src/phase4Release.js';

const serviceId='srv-dahs71qd0e5s738n94c0';
const origin='https://whoop-telegram-webhook.onrender.com';
const worker='whoop-briefing-scheduler';
const keychainService='whoop-render-release-attestation';
const hex=/^[a-f0-9]{64}$/;
const requireMatch=value=>{if(!value)throw Error('ATTESTATION_CHECK_FAILED');};

async function smallJson(response){
 requireMatch(response.status===200&&/^application\/json\b/i.test(response.headers.get('content-type')??''));
 const reader=response.body.getReader(),chunks=[];
 let bytes=0;
 try{
  for(;;){
   const {value,done}=await reader.read();
   if(done)break;
   bytes+=value.length;requireMatch(bytes<=2048);chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks,bytes).toString('utf8'));
 }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

async function verifiedProof(sha){
 const ready=await smallJson(await fetch(origin+'/health',{redirect:'error',cache:'no-store',
  headers:{accept:'application/json'},signal:AbortSignal.timeout(90_000)}));
 requireMatch(ready.ok===true&&ready.service==='telegram-webhook'&&ready.scheduler==='enabled');
 const key=execFileSync('/usr/bin/security',['find-generic-password','-s',keychainService,'-a',serviceId,'-w'],
  {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10_000}).trim();
 requireMatch(hex.test(key));
 const timestamp=String(Date.now()),nonce=randomBytes(16).toString('hex');
 const signature=signReleaseAttestation(key,{serviceId,sha,timestamp,nonce});
 const result=await smallJson(await fetch(origin+RELEASE_ATTESTATION_PATH,{method:'POST',redirect:'error',cache:'no-store',
  headers:{accept:'application/json','x-release-sha':sha,'x-release-timestamp':timestamp,'x-release-nonce':nonce,'x-release-signature':signature},
  signal:AbortSignal.timeout(12_000)}));
 requireMatch(result.ok===true&&result.serviceId===serviceId&&result.sha===sha&&hex.test(result.proof??''));
 return result.proof;
}

async function compareSsh(proof){
 let size=0;
 const chunks=[];
 for await(const chunk of process.stdin){
  size+=chunk.length;requireMatch(size<=80);chunks.push(chunk);
 }
 const viaSsh=Buffer.concat(chunks,size).toString('utf8').trim();
 requireMatch(hex.test(viaSsh)&&timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(viaSsh,'hex')));
}

function uploadWorker(proof,sha,configPath){
 const config=JSON.parse(readFileSync(configPath,'utf8'));
 requireMatch(config.name===worker&&config.vars?.BRIEFING_RELEASE_SHA===sha&&config.vars.BRIEFING_CONFIG_PROOF===undefined
  &&config.vars.BRIEFING_ENDPOINT_URL===origin+'/internal/briefing/run'&&config.main
  &&JSON.stringify([...config.triggers.crons].sort())===JSON.stringify(['*/10 0-3 * * *','10 4-23 * * *']));
 // The only input containing the proof goes to Wrangler over stdin. Never echo its output.
 const result=spawnSync('wrangler',['versions','upload','--name',worker,'--config',configPath,'--secrets-file','/dev/stdin',
  '--keep-vars','--upload-source-maps=false','--message',`Verified release ${sha.slice(0,12)}`],{
  input:JSON.stringify({BRIEFING_CONFIG_PROOF:proof}),timeout:120_000,encoding:'utf8',
  env:{...process.env,CI:'true',WRANGLER_WRITE_LOGS:'false',WRANGLER_SEND_METRICS:'false',
   WRANGLER_SEND_ERROR_REPORTS:'false',CLOUDFLARE_AUTH_USE_KEYRING:'true'},
 });
 requireMatch(result.status===0);
}

try{
 const [mode,sha,configPath,...rest]=process.argv.slice(2);
 requireMatch(['check','compare-ssh','stage-worker'].includes(mode)&&!rest.length&&Boolean(configPath)===(mode==='stage-worker'));
 requireReleaseSha(sha);
 const proof=await verifiedProof(sha);
 if(mode==='compare-ssh')await compareSsh(proof);
 if(mode==='stage-worker')uploadWorker(proof,sha,configPath);
 process.stdout.write(JSON.stringify({ok:true,sha,mode})+'\n');
}catch{
 process.stderr.write('RENDER_RELEASE_ATTESTATION_FAILED\n');
 process.exitCode=1;
}
