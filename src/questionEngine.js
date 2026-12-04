/**
 * Information-Gain 問題引擎（PA7）。
 *
 * 從「可能解釋這個訊號」的候選 journal 類別中，排出一個分數，
 * 選**恰好一個**最值得問的類別，組成**恰好一題**的訊息。
 *
 * ## 政策與引擎分離
 *
 * 候選類別與問句樣板全部放在 `src/proactivePolicy.js` 的
 * `INFORMATION_GAIN_POLICY.CANDIDATES`，這個檔案只負責排序與挑選。
 * 要增減可以問的主題，改政策就好，不用動引擎。
 *
 * ## 分數不是統計量
 *
 * 這裡算出來的「資訊增益分數」只是排序用的產品啟發式（權重見
 * `src/proactivePolicy.js` 的 `INFORMATION_GAIN_POLICY`），不是任何形式的
 * 機率或統計顯著性。真正的資料充分度另外由 `assessJournalAssociation()`
 * 判斷。
 */

import { assessJournalAssociation, READINESS_STATUS } from './readiness.js';
import { CONFIDENCE } from './analytics/correlation.js';
import { INFORMATION_GAIN_POLICY } from './proactivePolicy.js';
import { CATEGORIES as JOURNAL_CATEGORIES } from './journal.js';
import { DEVIATION } from './analytics/anomaly.js';
import { addDays } from './time.js';
import { t } from './localization.js';
import {journalAssociationProgress,journalExposureDays,ASSOCIATION_WINDOW_DAYS} from './journalAssociationProgress.js';

/**
 * 候選類別來自集中的政策設定（不是寫死在引擎裡）。
 * 開機時就檢查每一個候選都真的是 Journal 支援的類別——政策 寫錯
 * 會在這裡立刻爆掉，而不是等到某天真的要問問題時才發現寫不進 journal。
 */
export const QUESTION_CANDIDATES = Object.keys(INFORMATION_GAIN_POLICY.CANDIDATES);
for (const c of QUESTION_CANDIDATES) {
  if (!JOURNAL_CATEGORIES.includes(c)) {
    throw new Error(`INFORMATION_GAIN_POLICY.CANDIDATES 含有 journal 不支援的類別：${c}`);
  }
}

const QUALITY_SCORE = {
  [CONFIDENCE.BETTER]: 1,
  [CONFIDENCE.MODERATE]: 0.75,
  [CONFIDENCE.LOW]: 0.5,
  [CONFIDENCE.INSUFFICIENT]: 0.5, // 還不知道，中性分數——不因為沒歷史就懲罰新類別
};

const SEVERITY_SCORE = { [DEVIATION.STRONG]: 1, [DEVIATION.NOTABLE]: 0.6, [DEVIATION.MILD]: 0.3 };

const PUBLIC_METRICS = new Set(['hrv','rhr','recovery','respiratory_rate','sleep_performance',
  'sleep_debt','previous_day_strain']);

const CATEGORY_PROMPT = INFORMATION_GAIN_POLICY.CANDIDATES;

/**
 * 幫一個候選類別打分。
 *
 * @param {string} category
 * @param {object} signal 觸發這次評估的訊號（detectSignals() 的一筆）
 * @param {object[]} journalEvents 這個使用者的 journal 歷史
 * @param {{date:string,value:number}[]} metricSeries 訊號指標的完整序列
 */
export function scoreCandidate({
  category, signal, journalEvents = [], metricSeries = [],
}) {
  const readiness = assessJournalAssociation({
    journalEvents, metricSeries, category, lagDays: 1,
  });
  const priorScore = readiness.data_quality
    ? (QUALITY_SCORE[readiness.data_quality] ?? 0.5)
    : 0.5;
  const severityScore = SEVERITY_SCORE[signal.level] ?? 0.3;

  const w = INFORMATION_GAIN_POLICY.WEIGHTS;
  const score = w.PRIOR_ASSOCIATION_STRENGTH * priorScore + w.SIGNAL_SEVERITY * severityScore;

  return {
    category,
    score,
    prior_score: priorScore,
    severity_score: severityScore,
    association_readiness: readiness.status,
  };
}

/**
 * 選出恰好一個候選類別。
 *
 * @param {Set<string>} excludeCategories 今天已經有 journal、或最近才問過
 *   （反騷擾冷卻中）的類別——這些直接排除，不進排序。
 * @returns {?object} { category, score, question, candidates } 或
 *   null（所有候選都被排除，呼叫端要降級成 NOTIFY）
 */
export function selectQuestion({
  signal, journalEvents = [], metricSeries = [], excludeCategories = new Set(), locale = 'zh-TW',
}) {
  const candidates = QUESTION_CANDIDATES
    .filter((c) => !excludeCategories.has(c))
    .map((category) => scoreCandidate({
      category, signal, journalEvents, metricSeries,
    }));

  if (!candidates.length) return null;

  // 分數高者優先；同分時用政策裡的宣告順序（穩定排序），
  // 保證同樣的輸入永遠選出同一個類別。
  const ranked = [...candidates].sort((a, b) => b.score - a.score);
  const top = ranked[0];

  return {
    category: top.category,
    score: top.score,
    question: buildQuestionText({ category: top.category, signal, locale }),
    /**
     * ★ R2-M-02：這一題**在問哪一天的行為**。
     *
     * 由類別的樣板決定（「昨天有喝酒嗎？」問的是訊號日的前一天），
     * 在問題被建立的這一刻就算出來並持久化 —— 絕不留到回答時再由
     * parser 的預設值去猜。
     */
    targetDate: questionTargetDate({ category: top.category, signal }),
    candidates: ranked,
  };
}

/**
 * 「這一題在問哪一天」。
 *
 * @returns {?string} YYYY-MM-DD；算不出來（訊號沒有 health_date）回 null，
 *   呼叫端據此不寫 target date（fail open 到既有的 health_date 錨定）。
 */
export function questionTargetDate({ category, signal }) {
  const anchor = signal?.health_date ?? null;
  if (!anchor || !/^\d{4}-\d{2}-\d{2}$/.test(String(anchor))) return null;
  const offset = INFORMATION_GAIN_POLICY.TARGET_DAY_OFFSET?.[category];
  if (!Number.isInteger(offset)) return anchor;
  return addDays(anchor, offset);
}

/** 訊號 + 類別 → 一句話的問題。純樣板，不是 LLM 生成。 */
export function buildQuestionText({ category, signal, locale = 'zh-TW' }) {
  const metric = t(locale, PUBLIC_METRICS.has(signal.metric)
    ? `metric.${signal.metric}` : 'answer.metricUnknown');
  const direction = t(locale, `proactive.direction.${signal.direction ?? 'flat'}`);
  const level = signal.level === DEVIATION.STRONG
    ? t(locale, 'proactive.questionLevel.strong')
    : signal.level === DEVIATION.NOTABLE ? t(locale, 'proactive.questionLevel.notable') : '';
  const prompt = t(locale, `proactive.prompt.${category in CATEGORY_PROMPT ? category : 'other'}`);
  return t(locale, 'proactive.question', { metric, direction, level, prompt });
}

/**
 * 這是唯一規則：一次最多問一題。存在只是把規則明文化並可測試，
 * 不是給呼叫端調整的旋鈕。
 */
export const MAX_QUESTIONS_PER_EVENT = INFORMATION_GAIN_POLICY.MAX_QUESTIONS_PER_EVENT;

/** Daily sampling is observational: neither missing answers nor skipped days
 * become a NO. Every selected category gets its own ordinary answer authority. */
export const DAILY_QUESTION_COUNT=3;
export const DAILY_SELECTION_POLICY_VERSION='smart-daily-v2';

function noAnswerStreak(category,history,knownFacts,targetDate){
 const fromDate=addDays(targetDate,1-ASSOCIATION_WINDOW_DAYS),answers=new Map();
 // Latest answer for one date wins; renewed edit capabilities are not extra days.
 const ordered=history.filter(h=>h.category===category&&h.target_date<=targetDate
  &&['YES','NO','NOT_SURE','SKIPPED'].includes(h.selected_choice)
  &&['COMPLETED','NOT_SURE','SKIPPED'].includes(h.state))
  .sort((a,b)=>String(a.answered_at??a.created_at??'').localeCompare(String(b.answered_at??b.created_at??'')));
 for(const h of ordered)answers.set(h.target_date,h.selected_choice);
 for(const fact of knownFacts)if(fact.category===category&&fact.fact_status==='ACTIVE'&&fact.content_state==='PRESENT'
  &&fact.health_date>=fromDate&&fact.health_date<=targetDate)answers.set(fact.health_date,'NOT_SURE');
 for(const [date,exposure]of journalExposureDays(knownFacts,{topic:category,fromDate,toDate:targetDate}))
  answers.set(date,exposure==='EXPOSED'?'YES':'NO');
 let count=0;for(const [,answer]of [...answers].sort(([a],[b])=>b.localeCompare(a))){if(answer!=='NO')break;count++;}
 return count;
}

function nextQuestionRotation(past){
 for(const row of past){
  let diagnostics;try{diagnostics=JSON.parse(row.diagnostics_json??'null');}catch{continue;}
  if(Number.isSafeInteger(diagnostics?.questionRotation)&&diagnostics.questionRotation>=0)return diagnostics.questionRotation+1;
 }
 return new Set(past.map(h=>h.target_date)).size;
}

export function selectDailyQuestions({topics,trackingTopics=[],excludedTopics=[],history=[],knownFacts=[],healthDay,targetDate,signal=null,anomalyCategory=null}){
 const progress=new Map(journalAssociationProgress({facts:knownFacts,topics,targetDate}).map(p=>[p.topic,p]));
 const candidates=topics.filter(c=>JOURNAL_CATEGORIES.includes(c)&&!excludedTopics.includes(c))
  .filter(c=>!knownFacts.some(f=>f.category===c&&f.health_date===targetDate&&f.fact_status==='ACTIVE'&&f.content_state==='PRESENT')
   &&!history.some(h=>h.category===c&&h.target_date===targetDate&&['COMPLETED','NOT_SURE','SKIPPED'].includes(h.state)))
  .map(category=>{
   const past=history.filter(h=>h.category===category&&h.target_date<=targetDate).sort((a,b)=>String(b.target_date).localeCompare(String(a.target_date)));
   const lastAsked=past[0]?.target_date??null,age=lastAsked?Math.max(0,Math.round((Date.parse(targetDate)-Date.parse(lastAsked))/86400000)):Infinity;
   const observation=progress.get(category),noStreak=noAnswerStreak(category,history,knownFacts,targetDate);
   if(noStreak>=14&&age<7)return null;
   if(age<2&&observation.remaining!==1)return null;
   // Count-ready topics no longer need to win the "almost ready" slot.
   const deficitPriority=observation.ready?Infinity:observation.remaining;
   const relevant=Boolean(signal?.relevantTopics?.includes(category)),tracking=trackingTopics.includes(category)?1:0;
   const reason=observation.remaining===1?'NEAR_ANALYSIS':tracking?'PERSONAL_TRACKING':relevant?'MISSING_CONTEXT':'ROTATION_NEUTRAL';
   const tie=(Date.parse(healthDay)/86400000+topics.indexOf(category))%topics.length;
   return {category,reason,lastAsked,remaining:observation.remaining,noStreak,deficitPriority,tracking,relevant,tie,
    // Rotation advances once per question occasion, not on retries or rendering.
    questionRotation:nextQuestionRotation(past)};
  }).filter(Boolean).sort((a,b)=>a.deficitPriority-b.deficitPriority
   ||(a.lastAsked??'').localeCompare(b.lastAsked??'')||b.tracking-a.tracking||Number(b.relevant)-Number(a.relevant)
   ||a.tie-b.tie||a.category.localeCompare(b.category));
 // Promote one eligible dated anomaly. All other topics keep their E3 order.
 const priority=candidates.findIndex(candidate=>candidate.category===anomalyCategory);
 if(priority>=0){
  const [first]=candidates.splice(priority,1);
  candidates.unshift({...first,reason:'ANOMALY'});
 }
 const ranking=candidates.map(({deficitPriority,...candidate})=>candidate);
 return ranking.slice(0,DAILY_QUESTION_COUNT).map(candidate=>({...candidate,targetDate,candidates:ranking,sampling:'ADAPTIVE_OBSERVATIONAL',policyVersion:DAILY_SELECTION_POLICY_VERSION}));
}

// Legacy single-question callers retain their shape; daily delivery uses the
// plural API and one shared optional-message reservation.
export function selectDailyQuestion(input){return selectDailyQuestions(input)[0]??null;}
