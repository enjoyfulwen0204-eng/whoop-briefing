import {readableRow,fail} from './phase4Core.js';
import {localDate,addDays} from './time.js';
import {JOURNAL_COPY,TOPICS,TOPIC_ICONS,presentationLocale} from './stage7Registry.js';
import {journalAssociationProgress,renderJournalProgress,readJournalAssociationFacts} from './journalAssociationProgress.js';

const complete=row=>['COMPLETED','NOT_SURE','SKIPPED'].includes(row.state);
export const dailyBatch=row=>JSON.parse(row?.diagnostics_json??'null')?.dailyBatch??null;
export const dailyBatchParent=row=>JSON.parse(row?.diagnostics_json??'null')?.dailyBatchParent??null;
// Webhook recovery and card expiry must agree about which staged answer
// can still be applied to the current question.
export function canResumeDirectAnswer(actor,row,root,at){
 const live=value=>readableRow(value)&&value.user_id===actor.control.userId&&value.chat_id===actor.chat&&
  value.lifecycle_generation===actor.state.lifecycle_generation&&value.auth_generation===actor.state.auth_generation&&
  value.timezone===actor.state.timezone&&value.expires_at>at&&
  JSON.parse(value.diagnostics_json??'null')?.profileRevision===actor.profileRevision;
 if(!live(row)||row.state!=='CONFIRM'||!row.correction_key)return false;
 const d=JSON.parse(row.diagnostics_json);
 if(!d.directAnswer&&!d.directNote)return false;
 if(!d.dailyBatchParent)return true;
 if(!live(root)||root.interaction_id!==d.dailyBatchParent||root.message_id!==row.message_id||
   !['ISSUED','COMPLETED'].includes(root.state))return false;
 const batch=dailyBatch(root);
 return Boolean(batch?.ids?.includes(row.interaction_id)&&(batch.focus??batch.ids[batch.index])===row.interaction_id);
}
const COPY={
 'zh-TW':{title:(date,yesterday,n)=>`📔 ${yesterday?`昨天（${date}）`:`${date} · `}${n} 個小問題`,done:n=>`🎉 今天 ${n} 題完成！`},
 en:{title:(date,yesterday,n)=>`📔 ${yesterday?`Yesterday (${date})`:date} · ${n} quick questions`,done:n=>`🎉 All ${n} questions done today!`},
 vi:{title:(date,yesterday,n)=>`📔 ${yesterday?`Hôm qua (${date})`:date} · ${n} câu hỏi nhỏ`,done:n=>`🎉 Đã xong ${n} câu hỏi hôm nay!`},
};

/** A session is transport state, never a Journal fact. Each answer retains its
 * own registered capability and revision. No new schema or notification lane. */
export function createStage7DailyBatch({core,db,stores,interactions}){
 async function parent(actor,row){
  const id=dailyBatchParent(row);if(!dailyBatch(row)&&!id)return null;
  const root=dailyBatch(row)?row:await interactions.read(actor.control.userId,id);
  return readableRow(root)&&root.user_id===actor.control.userId&&root.chat_id===actor.chat&&['ISSUED','COMPLETED'].includes(root.state)
   &&root.lifecycle_generation===actor.state.lifecycle_generation&&root.auth_generation===actor.state.auth_generation&&root.timezone===actor.state.timezone
   &&JSON.parse(root.diagnostics_json??'null')?.profileRevision===actor.profileRevision&&dailyBatch(root)&&root.expires_at>core.timestamp()?root:null;
 }
 async function issue(actor,{semanticKey,dayKey,targetDate,selections}){
  const issued=await interactions.issue(actor,{kind:'DAILY',semanticKey,dayKey,targetDate,reason:'THREE_DAILY_QUESTIONS'});
  if(!issued.created)return issued;
  const ids=[];
  for(const [index,selection] of selections.entries()){
   const child=await interactions.issue(actor,{kind:'DAILY',category:selection.category,targetDate,reason:selection.reason,
    semanticKey:core.keys.lookup(['daily-batch-answer-v1',issued.row.interaction_id,index]),
    diagnostics:{dailyBatchParent:issued.row.interaction_id,dailyBatchIndex:index,questionVariant:selection.questionRotation??0,questionRotation:selection.questionRotation??0}});
   ids.push(child.row.interaction_id);
  }
  return {created:true,row:await interactions.update(actor,issued.row,{diagnostics_json:JSON.stringify({...JSON.parse(issued.row.diagnostics_json),dailyBatch:{version:1,ids,index:0,last:null,focus:null}})})};
 }
 async function replace(actor,old,fresh){
  const root=await parent(actor,old);if(!root)return;
  const batch=dailyBatch(root);if(batch.ids.includes(fresh.interaction_id))return;
  const index=batch.ids.indexOf(old.interaction_id);if(index<0)fail('STAGE7_BATCH_FENCED');
  batch.ids[index]=fresh.interaction_id;batch.focus=fresh.interaction_id;
  if(batch.last===old.interaction_id)batch.last=fresh.interaction_id;
  await interactions.update(actor,root,{diagnostics_json:JSON.stringify({...JSON.parse(root.diagnostics_json),dailyBatch:batch})});
 }
 async function answered(actor,row){
  const root=await parent(actor,row);if(!root||!complete(row))return root;
  const batch=dailyBatch(root),index=batch.ids.indexOf(row.interaction_id);if(index<0)fail('STAGE7_BATCH_FENCED');
  if(index<batch.index&&batch.last===row.interaction_id&&!batch.focus)return root;
  if(index===batch.index)batch.index++;
  batch.focus=null;batch.last=row.interaction_id;
  return interactions.update(actor,root,{state:batch.index===batch.ids.length?'COMPLETED':'ISSUED',
   diagnostics_json:JSON.stringify({...JSON.parse(root.diagnostics_json),dailyBatch:batch})});
 }
 async function retracted(actor,old){
  const root=await parent(actor,old);if(!root)return null;
  const index=dailyBatch(root).ids.indexOf(old.interaction_id);if(index<0)fail('STAGE7_BATCH_FENCED');
  // Retraction does not restore the deleted answer. The independently admitted
  // skip only completes this transport slot, leaving the other questions usable.
  const issued=await interactions.issue(actor,{kind:'DAILY',category:old.category,targetDate:old.target_date,
   diagnostics:{dailyBatchParent:root.interaction_id,dailyBatchIndex:index},
   semanticKey:core.keys.lookup(['daily-batch-retraction-v1',root.interaction_id,old.interaction_id,old.revision])});
  await interactions.bind(actor,issued.row.interaction_id,root.message_id);
  const row=await interactions.completeMissing(actor,issued.row,'SKIPPED');
  await replace(actor,old,row);await answered(actor,row);return render(actor,row);
 }
 async function render(actor,row){
  const root=await parent(actor,row);if(!root)return null;
  const batch=dailyBatch(root);
  if(batch.version!==1||!Array.isArray(batch.ids)||batch.ids.length<1||batch.ids.length>3||new Set(batch.ids).size!==batch.ids.length)fail('STAGE7_BATCH_FENCED');
  const children=await Promise.all(batch.ids.map(id=>interactions.read(actor.control.userId,id)));
  if(children.some(child=>!readableRow(child)||dailyBatchParent(child)!==root.interaction_id||child.target_date!==root.target_date))return interactions.expired(actor);
  const locale=presentationLocale(await db.getLocale(root.user_id)),c=JOURNAL_COPY[locale],copy=COPY[locale];
  const date=`${Number(root.target_date.slice(5,7))}/${Number(root.target_date.slice(8,10))}`;
  const progressDate=addDays(localDate(core.now(),actor.state.timezone),-1);
  const title=copy.title(date,root.target_date===progressDate,children.length);
  const active=children.find(child=>child.interaction_id===batch.focus)??children[batch.index];
  const refs=[],sources=[],keyboard=[];let body,sourceFacts=[];
  const addRef=child=>{refs.push([child.interaction_id,child.revision]);sources.push(child.privacy_artifact_id);};
  const tools=async(child,label='')=>{
   addRef(child);
   keyboard.push(await Promise.all([{text:`↩️ ${label}${c.edit}`,action:'edit'},{text:`📝 ${label}${c.note}`,action:'note'}].map(b=>interactions.button(actor,child,b))));
  };
  if(active){
   const card=await interactions.render(actor,active);addRef(active);
   body=`${children.indexOf(active)+1}/${children.length}\n${card.text}\n\n${c.dailyExpiry}`;
   const last=children.find(child=>child.interaction_id===batch.last);
   if(last&&last!==active&&complete(last)){
    const answer=last.state==='NOT_SURE'?c.unsure:last.state==='SKIPPED'?c.skip:last.selected_choice==='YES'?c.yes:c.no;
    body=`✅ ${c.saved}：${answer}\n\n${body}`;await tools(last);
   }
   keyboard.push(...card.replyMarkup.inline_keyboard);
  }else{
   const facts=await stores.withContext(root.user_id,{executionMode:'SHADOW'},context=>readJournalAssociationFacts(stores.journal,context,{targetDate:progressDate}));
   const topics=children.map(child=>child.category),relevant=facts.filter(f=>topics.includes(f.category));
   sourceFacts=relevant.map(f=>f.privacy_artifact_id);
   const last=children.find(child=>child.interaction_id===batch.last),answer=last?.state==='NOT_SURE'?c.unsure:last?.state==='SKIPPED'?c.skip:last?.selected_choice==='YES'?c.yes:c.no;
   body=copy.done(children.length)+(last?`\n✅ ${c.saved}：${answer}`:'')+'\n'+renderJournalProgress(journalAssociationProgress({facts:relevant,topics,targetDate:progressDate}),locale);
   for(const child of children)await tools(child,`${TOPIC_ICONS[child.category]} ${c.topics[TOPICS.indexOf(child.category)]} · `);
  }
  return {text:title+'\n\n'+body,replyMarkup:{inline_keyboard:keyboard},...(root.message_id?{editMessageId:root.message_id}:{}),
   stage7View:'DAILY_BATCH',stage7InteractionId:root.interaction_id,stage7Revision:root.revision,
   stage7InteractionRefs:[...new Map(refs.map(ref=>[ref[0],ref])).values()],stage7SourceInteractions:[...new Set(sources)],stage7SourceFacts:sourceFacts};
 }
 return {issue,parent,replace,answered,render,retracted};
}
