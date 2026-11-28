import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,now} from './accountSelfServiceFixture.js';

test('deactivation requires two confirmations, revokes both sharing directions and link, retains records, repeat is safe',async t=>{
 const f=await setup(t);const rows=await f.family.store.members();for(const [a,b] of [[0,1],[1,0]])await f.db.transaction(()=>f.family.store.change({actor:rows[a],peer:rows[b],kind:'grant',category:'daily',value:true}));
 let view=await f.open();view=await f.click(view,'stop');assert.equal((await f.db.getUser('a')).status,'ACTIVE');view=await f.click(view,'confirm');assert.equal((await f.db.getUser('a')).status,'ACTIVE');const finalButton=view.replyMarkup.inline_keyboard[0][0];view=await f.click(view,'final');assert.match(view.text,/已停用/);assert.deepEqual(view.replyMarkup,{remove_keyboard:true});
 assert.equal((await f.db.getUser('a')).status,'DISABLED');assert.equal(await f.db.resolveUserByChatId('101'),null);assert.ok(Object.values((await f.family.store.state()).grants).every(g=>!g.daily&&!g.alert&&!g.weekly));
 assert.equal(Number((await f.db.raw.execute("SELECT count(*) n FROM user_telegram WHERE user_id='a'")).rows[0].n),1);
 const repeated=await f.db.transaction(()=>f.control.handle({...f.input,callback:{data:finalButton.callback_data}}));assert.match(repeated.text,/失效/);assert.equal(f.calls(),1);
});
test('Owner sees erasure explanation without a confirmation button; cross-chat final cannot erase',async t=>{
 const f=await setup(t,{erase:true,ownerIds:['a']});let view=await f.open();view=await f.click(view,'erase');
 assert.match(view.text,/管理員帳號不能/);assert.equal(view.replyMarkup.inline_keyboard.flat().length,1);assert.match(view.replyMarkup.inline_keyboard[0][0].callback_data,/\.cancel$/);
 assert.ok(await f.db.getUser('a'));assert.equal(f.calls(),0);
 const g=await setup(t,{erase:true});let card=await g.open();card=await g.click(card,'erase');card=await g.click(card,'confirm');
 const button=card.replyMarkup.inline_keyboard[0][0];const result=await g.control.eraseFinal({chatId:'102',callback:{data:button.callback_data,message:{message_id:80}}});
 assert.equal(result.reply,null);assert.ok(await g.db.getUser('a'));assert.equal(g.calls(),0);
});
