import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,now} from './accountSelfServiceFixture.js';

for(const locale of ['zh-TW','en','vi'])test(`self-erasure has two confirmations, no recreated rows or duplicate reply (${locale})`,async t=>{
 const f=await setup(t,{erase:true,remote:false});await f.db.setLocale('a',locale);
 let view=await f.open();view=await f.click(view,'erase');assert.ok(await f.db.getUser('a'));
 for(const b of view.replyMarkup.inline_keyboard.flat())assert.match(b.text,/^\p{Extended_Pictographic}/u);
 view=await f.click(view,'confirm');assert.ok(await f.db.getUser('a'));
 const button=view.replyMarkup.inline_keyboard[0][0];view=await f.click(view,'erase_final');
 assert.match(view.text,/✅/);assert.deepEqual(view.replyMarkup,{remove_keyboard:true});assert.equal(await f.db.getUser('a'),null);assert.equal(await f.db.resolveUserByChatId('101'),null);
 assert.equal(f.calls(),1);assert.equal((await f.db.getUser('b')).status,'ACTIVE');
 const statements=(await f.db.raw.execute("SELECT name FROM sqlite_schema WHERE type='table'")).rows;
 const snapshot=async()=>{const all={};for(const {name} of statements)all[name]=(await f.db.raw.execute('SELECT * FROM "'+name+'"')).rows;return JSON.stringify(all);};
 const before=await snapshot(),sent=f.sent.length;
 const result=await f.processor.processUpdate({update_id:999,callback_query:{id:'late',data:button.callback_data,from:{id:101},message:{message_id:80,chat:{id:101,type:'private'}}}});
 assert.equal(result.outcome,'replayed');assert.equal(f.sent.length,sent);assert.equal(await snapshot(),before);
 assert.equal(Number((await f.db.raw.execute("SELECT COUNT(*) n FROM telegram_operations WHERE owner_user_id='a'")).rows[0].n),0);
 assert.equal(Number((await f.db.raw.execute("SELECT COUNT(*) n FROM telegram_processed_updates WHERE user_id='tg:101'")).rows[0].n),0);
});
