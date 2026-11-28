/** Test-only, private in-memory SQLite connection. The installed libsql client
 * still owns statement execution, result conversion and transaction behavior.
 * Node closes its prepared statements before closing this connection, avoiding
 * the libsql 0.5.29 native statement-finalizer lifetime in synthetic fixtures. */
import {DatabaseSync} from 'node:sqlite';
import LibsqlDatabase from 'libsql';
import {Sqlite3Client,Sqlite3Transaction} from '@libsql/client/sqlite3';

const primaryCodes=['SQLITE_OK','SQLITE_ERROR','SQLITE_INTERNAL','SQLITE_PERM','SQLITE_ABORT','SQLITE_BUSY','SQLITE_LOCKED','SQLITE_NOMEM','SQLITE_READONLY','SQLITE_INTERRUPT','SQLITE_IOERR','SQLITE_CORRUPT','SQLITE_NOTFOUND','SQLITE_FULL','SQLITE_CANTOPEN','SQLITE_PROTOCOL','SQLITE_EMPTY','SQLITE_SCHEMA','SQLITE_TOOBIG','SQLITE_CONSTRAINT','SQLITE_MISMATCH','SQLITE_MISUSE','SQLITE_NOLFS','SQLITE_AUTH','SQLITE_FORMAT','SQLITE_RANGE','SQLITE_NOTADB','SQLITE_NOTICE','SQLITE_WARNING'];
const extendedCodes=new Map([
 [261,'SQLITE_BUSY_RECOVERY'],[517,'SQLITE_BUSY_SNAPSHOT'],[773,'SQLITE_BUSY_TIMEOUT'],
 [262,'SQLITE_LOCKED_SHAREDCACHE'],[518,'SQLITE_LOCKED_VTAB'],
 [275,'SQLITE_CONSTRAINT_CHECK'],[531,'SQLITE_CONSTRAINT_COMMITHOOK'],[787,'SQLITE_CONSTRAINT_FOREIGNKEY'],
 [1043,'SQLITE_CONSTRAINT_FUNCTION'],[1299,'SQLITE_CONSTRAINT_NOTNULL'],[1555,'SQLITE_CONSTRAINT_PRIMARYKEY'],
 [1811,'SQLITE_CONSTRAINT_TRIGGER'],[2067,'SQLITE_CONSTRAINT_UNIQUE'],[2323,'SQLITE_CONSTRAINT_VTAB'],
 [2579,'SQLITE_CONSTRAINT_ROWID'],[2835,'SQLITE_CONSTRAINT_PINNED'],[3091,'SQLITE_CONSTRAINT_DATATYPE'],
]);

// Sqlite3Client recognizes this exact error class and converts it to LibsqlError.
// Preserve extended numeric codes; unknown extensions retain their primary code.
export function mapNodeSqliteError(error){
 if(error?.code!=='ERR_SQLITE_ERROR'||!Number.isInteger(error.errcode))return error;
 const code=extendedCodes.get(error.errcode)??primaryCodes[error.errcode&255]??'SQLITE_ERROR';
 return new LibsqlDatabase.SqliteError(error.message,code,error.errcode);
}
function invoke(operation){try{return operation();}catch(error){throw mapNodeSqliteError(error);}}
const argumentsFor=values=>values.length===1&&Array.isArray(values[0])?values[0]:values;
// The installed client converts Buffer.buffer directly. An exact-sized backing
// buffer is required; Buffer.from(bytes) may otherwise expose a pooled slab.
const valueForClient=value=>value instanceof Uint8Array?Buffer.from(value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength)):value;
const rowForClient=row=>Array.isArray(row)?row.map(valueForClient):row&&Object.fromEntries(Object.entries(row).map(([name,value])=>[name,valueForClient(value)]));

class MemoryStatement {
 #statement;
 constructor(statement){this.#statement=statement;statement.setAllowBareNamedParameters(true);}
 get reader(){return this.columns().length>0;}
 safeIntegers(enabled=true){invoke(()=>this.#statement.setReadBigInts(enabled));return this;}
 raw(enabled=true){
  if(!this.reader)throw new TypeError('This statement does not return data');
  invoke(()=>this.#statement.setReturnArrays(enabled));return this;
 }
 columns(){return invoke(()=>this.#statement.columns());}
 all(...values){return invoke(()=>this.#statement.all(...argumentsFor(values))).map(rowForClient);}
 get(...values){return rowForClient(invoke(()=>this.#statement.get(...argumentsFor(values))));}
 run(...values){
  const result=invoke(()=>this.#statement.run(...argumentsFor(values)));
  return {changes:Number(result.changes),lastInsertRowid:result.lastInsertRowid};
 }
}

export default class NodeSqliteMemoryDatabase {
 #database;
 constructor(path,options={}){
  if(path!==':memory:'||options===null||typeof options!=='object'||Array.isArray(options)||Object.keys(options).length)throw Error('SYNTHETIC_SQLITE_MEMORY_ONLY');
  // Both installed libsql and Node SQLite default to FK ON and DQS OFF. Keep
  // those settings explicit so this adapter never relaxes the fixture schema.
  this.#database=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true,enableDoubleQuotedStringLiterals:false});
 }
 get open(){return this.#database.isOpen;}
 get inTransaction(){return this.open&&this.#database.isTransaction;}
 prepare(sql){return new MemoryStatement(invoke(()=>this.#database.prepare(sql)));}
 exec(sql){return invoke(()=>this.#database.exec(sql));}
 pragma(sql,{simple=false}={}){
  const rows=this.prepare('PRAGMA '+sql).all();
  return simple?Object.values(rows[0]??{})[0]:rows;
 }
 close(){if(this.open)invoke(()=>this.#database.close());}
}

export function createNodeSqliteMemoryClient(intMode='number'){
 const database=new NodeSqliteMemoryDatabase(':memory:');
 const client=new Sqlite3Client(':memory:',{},database,intMode);
 client.transaction=async(mode='write')=>{
  await client.execute(mode==='write'?'BEGIN IMMEDIATE':mode==='read'?'BEGIN DEFERRED':'BEGIN');
  return new Sqlite3Transaction(database,intMode);
 };
 // The SDK's normal reconnect creates a native libsql connection. A fresh
 // private memory connection would also lose this fixture's schema/identity.
 client.reconnect=async()=>{throw Object.assign(Error('SYNTHETIC_SQLITE_RECONNECT_FORBIDDEN'),{code:'SYNTHETIC_SQLITE_RECONNECT_FORBIDDEN'});};
 return {database,client};
}
