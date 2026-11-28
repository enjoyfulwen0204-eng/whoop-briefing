import test from 'node:test';
import assert from 'node:assert/strict';
import {LibsqlError} from '@libsql/client/sqlite3';
import NodeSqliteMemoryDatabase,{createNodeSqliteMemoryClient,mapNodeSqliteError} from './nativeSqliteFixture.js';

function fixture(t,intMode='number'){
 const {database,client}=createNodeSqliteMemoryClient(intMode);
 t.after(()=>client.close());return {database,client};
}

test('private memory only; installed native FK/DQS defaults and independent connections are preserved',async t=>{
 for(const path of ['file:synthetic.db','https://synthetic.invalid',undefined])assert.throws(()=>new NodeSqliteMemoryDatabase(path),/SYNTHETIC_SQLITE_MEMORY_ONLY/);
 assert.throws(()=>new NodeSqliteMemoryDatabase(':memory:',{readonly:true}),/SYNTHETIC_SQLITE_MEMORY_ONLY/);
 const a=fixture(t),b=fixture(t);
 for(const f of [a,b]){
  assert.equal(f.database.pragma('foreign_keys',{simple:true}),1);
  assert.equal(f.database.pragma('journal_mode',{simple:true}),'memory');
  assert.equal((await f.client.execute('PRAGMA database_list')).rows[0].file,'');
  await assert.rejects(f.client.execute('SELECT "synthetic_literal"'),error=>error.code==='SQLITE_ERROR');
  await f.client.execute('CREATE TABLE isolated(value TEXT)');
 }
 await a.client.execute("INSERT INTO isolated VALUES ('only-a')");
 await assert.rejects(a.client.reconnect(),error=>error.code==='SYNTHETIC_SQLITE_RECONNECT_FORBIDDEN');
 assert.equal(a.database.open,true);assert.equal((await a.client.execute('SELECT count(*) AS n FROM isolated')).rows[0].n,1);
 assert.equal((await b.client.execute('SELECT count(*) AS n FROM isolated')).rows[0].n,0);
 a.client.close();assert.equal(a.database.open,false);
 await assert.rejects(a.client.execute('SELECT 1'),error=>error.code==='CLIENT_CLOSED');
 await assert.rejects(a.client.transaction(),error=>error.code==='CLIENT_CLOSED');
 assert.equal((await b.client.execute('SELECT count(*) AS n FROM isolated')).rows[0].n,0);
});

test('installed client keeps positional/named bindings, row metadata, write counts and exact-sized blobs',async t=>{
 const {client}=fixture(t);
 assert.equal((await client.execute('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT, bytes BLOB)')).rowsAffected,0);
 const first=await client.execute({sql:'INSERT INTO items(name,bytes) VALUES (?,?)',args:['first',new Uint8Array([1,2,3]).buffer]});
 assert.equal(first.rowsAffected,1);assert.equal(first.lastInsertRowid,1n);
 await client.execute({sql:'INSERT INTO items(name,bytes) VALUES (:name,:bytes)',args:{':name':'second',':bytes':null}});
 const result=await client.execute({sql:'SELECT id,name,bytes FROM items WHERE name=$name',args:{$name:'first'}});
 assert.deepEqual(result.columns,['id','name','bytes']);assert.deepEqual(result.columnTypes,['INTEGER','TEXT','BLOB']);
 assert.equal(result.rows.length,1);const row=result.rows[0];
 assert.equal(row[0],row.id);assert.equal(row[1],row.name);assert.equal(row[2],row.bytes);assert.equal(row.length,3);
 assert.deepEqual(Object.keys(row),['id','name','bytes']);
 assert.ok(row.bytes instanceof ArrayBuffer);assert.equal(row.bytes.byteLength,3);assert.deepEqual([...new Uint8Array(row.bytes)],[1,2,3]);
 assert.equal((await client.execute("UPDATE items SET name='updated' WHERE name='second'")).rowsAffected,1);
 assert.equal((await client.execute('SELECT name FROM items WHERE id=?',[2])).rows[0].name,'updated');
 assert.deepEqual((await client.execute('SELECT name FROM items WHERE id=?',[99])).rows,[]);
});

test('statement reuse resets bindings; writes are classified as non-readers by the installed executor',t=>{
 const {database}=fixture(t);database.exec('CREATE TABLE reusable(value TEXT, amount INTEGER)');
 const insert=database.prepare('INSERT INTO reusable VALUES (?,?)');
 assert.equal(insert.reader,false);assert.throws(()=>insert.raw(true),TypeError);
 assert.equal(insert.run(['first',1]).changes,1);assert.equal(insert.run(['second',2]).changes,1);
 const query=database.prepare('SELECT value,amount FROM reusable WHERE value=?').safeIntegers().raw();
 assert.equal(query.reader,true);assert.deepEqual(query.all(['first']),[['first',1n]]);
 assert.deepEqual(query.all(['second']),[['second',2n]]);assert.deepEqual(query.all(['missing']),[]);
 assert.deepEqual(query.raw(false).get(['second']),{value:'second',amount:2n});
});

test('64-bit integer results retain the installed client number/bigint/string contract',async t=>{
 const max=9223372036854775807n;
 for(const intMode of ['number','bigint','string']){
  const {client}=fixture(t,intMode);await client.execute('CREATE TABLE integers(value INTEGER)');
  await client.execute('INSERT INTO integers VALUES (?)',[max]);
  if(intMode==='number')await assert.rejects(client.execute('SELECT value FROM integers'),/safely represented/);
  else assert.equal((await client.execute('SELECT value FROM integers')).rows[0].value,intMode==='bigint'?max:String(max));
 }
});

test('real SQLite constraints retain native error codes/raw codes through LibsqlError',async t=>{
 const {client}=fixture(t);
 await client.executeMultiple("CREATE TABLE constrained(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, positive INTEGER CHECK(positive>0), parent INTEGER REFERENCES constrained(id)); INSERT INTO constrained VALUES(1,'first',1,NULL)");
 const cases=[
  ["INSERT INTO constrained VALUES(2,'first',1,NULL)",'SQLITE_CONSTRAINT_UNIQUE',2067],
  ["INSERT INTO constrained VALUES(3,NULL,1,NULL)",'SQLITE_CONSTRAINT_NOTNULL',1299],
  ["INSERT INTO constrained VALUES(4,'fourth',0,NULL)",'SQLITE_CONSTRAINT_CHECK',275],
  ["INSERT INTO constrained VALUES(5,'fifth',1,99)",'SQLITE_CONSTRAINT_FOREIGNKEY',787],
  ["INSERT INTO constrained VALUES(1,'duplicate',1,NULL)",'SQLITE_CONSTRAINT_PRIMARYKEY',1555],
  ['INVALID SQL','SQLITE_ERROR',1],
 ];
 await client.execute("CREATE TRIGGER deny_six BEFORE INSERT ON constrained WHEN NEW.id=6 BEGIN SELECT RAISE(ABORT,'synthetic-denied'); END");
 cases.push(["INSERT INTO constrained VALUES(6,'sixth',1,NULL)",'SQLITE_CONSTRAINT_TRIGGER',1811]);
 for(const [sql,code,rawCode] of cases)await assert.rejects(client.execute(sql),error=>error instanceof LibsqlError&&error.code===code&&error.rawCode===rawCode&&error.cause?.name==='SqliteError');
 assert.equal((await client.execute('SELECT count(*) AS n FROM constrained')).rows[0].n,1);
});

test('installed transaction/batch executors commit, roll back failed batches, and close open transactions',async t=>{
 const {client,database}=fixture(t);await client.execute('CREATE TABLE ledger(value TEXT UNIQUE)');
 let tx=await client.transaction();assert.equal(database.inTransaction,true);assert.equal(tx.closed,false);
 await tx.execute("INSERT INTO ledger VALUES ('committed')");await tx.commit();assert.equal(tx.closed,true);assert.equal(database.inTransaction,false);
 await assert.rejects(tx.execute('SELECT 1'),error=>error.code==='TRANSACTION_CLOSED');
 tx=await client.transaction();await tx.execute("INSERT INTO ledger VALUES ('rolled-back')");await tx.rollback();
 tx=await client.transaction();await tx.execute("INSERT INTO ledger VALUES ('closed')");tx.close();assert.equal(database.inTransaction,false);
 await assert.rejects(client.batch(["INSERT INTO ledger VALUES ('batch')","INSERT INTO ledger VALUES ('committed')"]),error=>error.code==='SQLITE_CONSTRAINT_UNIQUE');
 await client.executeMultiple("BEGIN; INSERT INTO ledger VALUES ('unfinished')");
 assert.deepEqual((await client.execute('SELECT value FROM ledger ORDER BY value')).rows.map(row=>row.value),['committed']);
});

test('busy/locked mapping preserves coordination codes and unexpected errors remain failures',()=>{
 for(const [rawCode,code] of [[5,'SQLITE_BUSY'],[6,'SQLITE_LOCKED'],[517,'SQLITE_BUSY_SNAPSHOT'],[262,'SQLITE_LOCKED_SHAREDCACHE']]){
  const error=mapNodeSqliteError(Object.assign(Error('synthetic'),{code:'ERR_SQLITE_ERROR',errcode:rawCode}));
  assert.equal(error.code,code);assert.equal(error.rawCode,rawCode);assert.equal(error.name,'SqliteError');
 }
 const unexpected=Object.assign(Error('synthetic'),{code:'UNEXPECTED_FAILURE'});assert.equal(mapNodeSqliteError(unexpected),unexpected);
});

test('connection close invalidates held statements deterministically across repeated memory lifetimes',()=>{
 const retained=[];
 for(let i=0;i<64;i++){
  const database=new NodeSqliteMemoryDatabase(':memory:'),statement=database.prepare('SELECT ? AS value');
  assert.equal(statement.get([i]).value,i);retained.push(statement);
  database.exec('BEGIN');assert.equal(database.inTransaction,true);database.close();
  assert.equal(database.open,false);assert.equal(database.inTransaction,false);
  assert.throws(()=>statement.get([i]),error=>error.code==='ERR_INVALID_STATE');
  database.close();
 }
 for(const statement of retained)assert.throws(()=>statement.all([0]),error=>error.code==='ERR_INVALID_STATE');
});
