import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,now} from './accountSelfServiceFixture.js';
import {revokeWhoopAccess} from '../src/accountSelfService.js';
import {handleOnboardingMessage} from '../src/onboarding.js';

test('disconnect is durable through real receipt root; remote failure still erases tokens, fences auth, preserves rows and reconnects',async t=>{
 const f=await setup(t,{remote:false});const before=await f.db.getTokens('a');let view=await f.open();view=await f.click(view,'disconnect');view=await f.click(view,'confirm');
 assert.match(view.text,/WHOOP 那邊可能還保留授權/);const after=await f.db.getTokens('a');assert.equal(after.accessToken,'');assert.equal(after.refreshToken,'');assert.equal(after.authGeneration,before.authGeneration+1);assert.equal((await f.db.getOnboarding('a')).failureCode,'REAUTH_REQUIRED');assert.equal((await f.db.getUser('a')).status,'ACTIVE');assert.equal(f.calls(),1);
 const reconnect=await f.db.transaction(()=>handleOnboardingMessage({db:f.db,user:f.input.user,text:'/connect',clientId:'synthetic',redirectUri:'https://example.invalid/callback',now:now()}));assert.ok(reconnect);
 assert.equal(Number((await f.db.raw.execute("SELECT count(*) n FROM user_whoop_tokens WHERE user_id='a'")).rows[0].n),1);
});
test('all account buttons have emoji in all locales; old/cross-chat callbacks cannot mutate',async t=>{
 const f=await setup(t);for(const locale of ['zh-TW','en','vi']){await f.db.setLocale('a',locale);const view=await f.open();for(const b of view.replyMarkup.inline_keyboard.flat())assert.match(b.text,/^\p{Extended_Pictographic}/u);const result=await f.db.transaction(()=>f.control.handle({...f.input,chatId:'102',callback:{data:view.replyMarkup.inline_keyboard[0][0].callback_data}}));assert.ok(result.text);assert.equal(f.calls(),0);}
});
test('official revoke uses only fixed endpoint, bounded DELETE, no response payload and fail-safe result',async()=>{
 let called=0;assert.equal(await revokeWhoopAccess('SYNTHETIC',{fetchImpl:async(url,opts)=>{called++;assert.equal(url,'https://api.prod.whoop.com/developer/v2/user/access');assert.equal(opts.method,'DELETE');assert.ok(opts.signal);return {ok:true};}}),true);assert.equal(called,1);assert.equal(await revokeWhoopAccess('SYNTHETIC',{fetchImpl:async()=>{throw Error('private');}}),false);
});
