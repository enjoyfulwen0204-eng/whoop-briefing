#!/usr/bin/env node
import {createMorningSnapshotStore} from './morningReportSnapshot.js';
import {MORNING_RESOURCES,readMorningHistory} from './morningSources.js';
import {captureWhoopInput,assertWhoopInput} from './whoopInputFence.js';
import {onDemandBodyEnabled} from './onDemandBodyEnergy.js';
import {requireRecoveryScope} from './recoveryPolicy.js';
import {recordStage8SyncSubject} from './stage8PostSync.js';
import {SCHEMA_TRANSITION_PROFILE,assertSchemaTransitionProfile,schemaTransitionRuntimeProfileFor} from './schemaTransitionProfile.js';
import {createStage8MorningRuntime} from './stage8MorningRuntime.js';
import {createBodyEnergyRuntime,bodyEnergyConfiguration} from './bodyEnergyRuntime.js';
import {traceExecutionOperation} from './executionTelemetry.js';
import {prepareReadOnly,settledReadPreparation} from './readOnlyPreparation.js';
import {syncShouldYield} from './syncContinuation.js';
import { summarizeSync, syncAuthorizesDrain, aggregateSyncOutcome } from './syncResult.js';
import { withSyncOwnership } from './syncOwnership.js';
import { requireRuntimeConnection } from './runtimeAdmission.js';
import {currentDurableExecution} from './phase4ExecutionContext.js';
// 進入點：Cloudflare 主排程與 GitHub 備援共用這支 canonical runner。
//
// Cloudflare（UTC）： */10 * * * *；GitHub 備援：17 * * * *
//
// ## Multi-user
//
// 每次執行會撈出所有 ACTIVE 使用者，然後**各自獨立**處理：
//   - 各自的時區（users.timezone，不是全域 TIMEZONE）
//   - 各自的 WHOOP token 與 refresh lease（鎖名帶 userId）
//   - 各自的 Telegram 目的地（user_telegram）
//   - 各自的報告去重 / claim（key 含 user_id）
//   - 各自的同步狀態
//
// **失敗隔離**：一個使用者出錯絕不影響其他人（mapWithConcurrency 個別捕捉）。
// 併發上限 MAX_USER_CONCURRENCY（預設 3），避免撞 WHOOP rate limit。
//
// 刻意全天跑：daily 的去重 key 是 health_date（主睡眠結束的當地日期），不是執行
// 當下的日期，所以下午才起床、或跨午夜才跑到都能正確補發，而且不會重複發。

import { randomUUID } from 'node:crypto';

import {
  CRON, WEEKLY, WHOOP_RECONCILE, WHOOP_SYNC, loadDotEnvIfPresent, loadEnv,
} from './config.js';
import {
  GLOBAL_SCOPE, userScope, USER_STATUS, RECONCILE_RESULT,
} from './schema.js';
import { createDb } from './db.js';
import { createWhoopClient } from './whoop.js';
import { createDataSource } from './dataSource.js';
import { createCoach } from './coach.js';
import { createTelegram } from './telegram.js';
import { runDaily } from './daily.js';
import { LANGUAGE_SELECTOR, t } from './localization.js';
import { runWeekly } from './weekly.js';
import { checkRepoFreshness } from './maintenance.js';
import { createSync, isSyncDue } from './sync.js';
import {createStage7Runtime} from './stage7Runtime.js';
import { checkAndAct } from './proactiveAgent.js';
import { reapExpiredProactiveQuestions } from './proactiveReaper.js';
import { runGuardian } from './guardian.js';
import { runPredictionCycle } from './predictionPipeline.js';
import { runHealthspanSnapshot } from './healthspanEngine.js';
import { loadDailyMetrics } from './dailyMetrics.js';
import { capabilityStatusForField, isKnownUnavailable } from './capabilityMap.js';
import { HEARTBEAT_COMPONENT } from './guardianPolicy.js';
import { mapWithConcurrency } from './concurrency.js';
import { addDays, completedWeeks, localDate, localTime, localWeekday } from './time.js';
import { log, describeError } from './logger.js';
import { checkPeerScheduler } from './schedulerWatchdog.js';
import { requireTriggerSource } from './schedulerPolicy.js';
import { phase4AuthorityKeys } from './publicBetaConfig.js';
import { lifecycleOutputDb, SCHEDULED_OUTPUT_WRITERS } from './lifecycleOutput.js';
import { withDeliveryAuthorization, isAccountInactiveError } from './accountLifecycle.js';
import { resumeOnboardingBootstraps as resumeOnboarding } from './onboardingBootstrap.js';
import { drainWhoopWebhookEvents } from './whoopWebhookProcessor.js';
import { createReconciler, isReconcileDue } from './reconcile.js';

/** 預測要往回看幾天的 daily_metrics（涵蓋訓練 + 時序切分所需的長度）。 */
const PREDICTION_LOOKBACK_DAYS = 180;

const unsafeReportStatuses = new Set(['telegram_failed', 'delivery_ambiguous', 'claim_busy', 'claim_lost']);

export function reportFailureForTick(daily, weekly) {
  const dailyUnsafe = unsafeReportStatuses.has(daily?.status);
  const weeklyUnsafe = unsafeReportStatuses.has(weekly?.status);
  const knownAmbiguity = daily?.status === 'delivery_ambiguous' && daily.newAmbiguity === false;
  return {unsafe: dailyUnsafe || weeklyUnsafe, failed: (dailyUnsafe && !knownAmbiguity) || weeklyUnsafe};
}

/**
 * 判斷某個使用者現在有沒有事要做。**用該使用者自己的時區算**，
 * 所以 Alice（台北）與 Bob（紐約）在同一個 UTC 瞬間可能是不同的當地日期。
 */
export async function dueForUser({ db, userId, timezone, now }) {
  const today = localDate(now, timezone);
  const yesterday = addDays(today, -1);
  const weekKey = completedWeeks(now, timezone).last.key;

  // daily 的 key 是 health_date，執行前還不知道最新睡眠屬於哪一天，所以無法
  // 精確判斷。保守做法：只有「今天與昨天兩個 health_date 都已 SENT」才算沒事做
  // —— 涵蓋正常當天發送、以及跨午夜補發昨天的情況。
  const daily=async()=>(await db.isSent(userId,'daily',today))&&(await db.isSent(userId,'daily',yesterday));
  // 補發寬限內（預設週一～週三）都算「該檢查週報」，週一故障不會整週漏掉
  const weekly=async()=>localWeekday(today)<=WEEKLY.CATCHUP_DAYS&&!(await db.isSent(userId,'weekly',weekKey));
  const [dailySettled,weeklyDue]=await settledReadPreparation([daily,weekly]);

  return {
    today, yesterday, weekKey, dailySettled, weeklyDue,
    anythingDue: !dailySettled || weeklyDue,
  };
}

/**
 * 正式排程的 FAST reconciliation 到期判斷。
 *
 * 權威是既有的 per-user/per-resource durable state。未完成窗永遠優先續跑；
 * 成功完成的資源則以正式排程的 24 小時節奏節流。DEEP state 不在這裡讀。
 */
export async function automaticFastReconciliationDue({
  db, userId, now,
  resources = WHOOP_RECONCILE.RESOURCES,
  minIntervalMs = WHOOP_RECONCILE.AUTOMATIC_MIN_INTERVAL_MS,
}) {
  const states = await db.getAllReconciliationState(userId);
  const byResource = new Map(states.map((state) => [state.resource, state]));
  const execution=currentDurableExecution();
  const dueResources = resources.filter((resource) => {
    const state=byResource.get(resource)??null;
    // A retry backoff is never evidence that a resource attempted by this
    // canonical parent finished. Keep it required without bypassing backoff.
    const attempt=Date.parse(state?.lastAttemptAt),success=Date.parse(state?.lastSuccessAt);
    const unfinished=execution?.syncContinuation&&attempt>=execution.claim.startedAt
      &&(!(success>=attempt)||Number(state?.consecutiveFailures)>0||state?.continuationFrom&&state?.continuationTo);
    return unfinished||isReconcileDue(state,{now,minIntervalMs});
  });
  return { due: dueResources.length > 0, dueResources };
}

/** 只保留排程觀測需要的安全 metadata，不把 provider payload 放進 summary。 */
export function summarizeFastReconciliation(plan, results = []) {
  const count = (value) => results.filter((r) => r?.result === value).length;
  const complete = (plan?.dueResources??[]).every(resource=>results.some(r=>r?.resource===resource&&r?.scope==='recent'
    &&(r.result===RECONCILE_RESULT.SUCCESS||r.result===RECONCILE_RESULT.SKIPPED&&r.reason==='not_due')));
  return {
    complete,
    due: Boolean(plan?.due),
    dueResources: [...(plan?.dueResources ?? [])],
    attempted: results.filter((r) => r?.result !== RECONCILE_RESULT.SKIPPED).length,
    completed: count(RECONCILE_RESULT.SUCCESS),
    partial: count(RECONCILE_RESULT.PARTIAL),
    failed: count(RECONCILE_RESULT.FAILED),
    fenced: count(RECONCILE_RESULT.FENCED),
    deferred: count(RECONCILE_RESULT.SKIPPED),
    discrepancies: results.reduce(
      (n, r) => n + Number(r?.missing ?? 0) + Number(r?.tombstonesUnresolved ?? 0), 0,
    ),
    results: results.map((r) => ({
      resource: r?.resource, scope: r?.scope, result: r?.result,
      reason: r?.reason ?? null, errorClass: r?.errorClass ?? null,
    })),
  };
}

/**
 * 跑一個使用者的完整流程。**這個函式不對外拋錯以外的副作用**：
 * 每個階段各自 try/catch，回傳結構化結果。
 *
 * `deps` 讓測試可以注入替身（預設就是真的實作），這樣「報告有沒有送到正確的
 * chat」「一個人失敗會不會影響另一個人」都可以真的驗，而不是只讀程式碼。
 */
export async function runForUser(options) {
 return traceExecutionOperation('USER_RUN',async()=>{
  if (!options.deps?.executionBudget) return runForUserOwned(options);
  return withSyncOwnership({db:options.db,userId:options.user.id,budget:options.deps.executionBudget},
    () => runForUserOwned(options));
 });
}

async function runForUserOwned({
  db, env, user, now, deps = {}, productionMaintenance = false, readinessOnly = false,
}) {
  const {
    makeTelegram = createTelegram,
    makeWhoop = createWhoopClient,
    makeCoach = createCoach,
    makeSource = createDataSource,
    daily = runDaily,
    weekly = runWeekly,
    makeSync = createSync,
    proactive = checkAndAct,
    reap = reapExpiredProactiveQuestions,
    predictionCycle = runPredictionCycle,
    healthspan = runHealthspanSnapshot,
    makeReconciler = createReconciler,
  } = deps;
  const uid = user.id;
  // ★ v17：worker 進入點捕捉這一輪的帳號啟用世代。
  //
  // 選取時已經過濾 ACTIVE + READY，但選取到送出之間會經過 provider 往返、
  // LLM 分析與多使用者併發 —— 帳號完全可能在那段時間被停用（甚至停用又
  // 啟用）。捕捉值之後會一路帶到 provider 階段與**送出授權**。
  const expectedLifecycleGeneration = Number.isInteger(user.lifecycleGeneration)
    ? user.lifecycleGeneration : null;
  const tz = user.timezone;
  const out = {
    userId: uid, timezone: tz, daily: null, weekly: null, sync: null, proactive: null,
    reaped: null, prediction: null, healthspan: null, skipped: null, errors: [],
    maintenance: null, reconciliation: null,
  };

  const lifecycleRejected = (value) => Array.isArray(value) ? value.some(lifecycleRejected)
    : ['ACCOUNT_INACTIVE', 'STALE_ACCOUNT_LIFECYCLE', 'account_inactive',
      'stale_lifecycle', 'suppressed_stale_lifecycle'].includes(value?.code ?? value?.status ?? value?.suppressed);
  const stopHealth = async (result) => {
    deps.executionBudget?.assert();
    if (lifecycleRejected(result)) { out.skipped = 'account_inactive'; return true; }
    try { await db.assertAccountActive(uid, expectedLifecycleGeneration); }
    catch (err) {
      if (!isAccountInactiveError(err)) throw err;
      out.skipped = 'account_inactive'; return true;
    }
    return false;
  };
  const yieldUser=options=>{
    if(!syncShouldYield(options))return false;
    out.sync ??= {outcome:'PARTIAL',complete:false,resources:[]};
    out.deferred=true;return true;
  };

  /**
   * 純 DB 狀態維護（R2-M-06）。
   *
   * **不呼叫 WHOOP、不呼叫 OpenRouter、不送 Telegram。** 只把資料庫裡的
   * 狀態機推向終局：
   *
   *   - 過期／被取代／被遺棄的主動問題與事件 → 誠實的終局結果
   *   - 歷史遺留的不安全 Telegram 綁定 → 退役（R2-H-01）
   *
   * 每一項都自己吞掉錯誤：維護是背景工作，絕不可以讓主流程失敗，
   * 也絕不可以讓其中一項的故障擋住另一項。
   */
  const runMaintenance = async () => {
    const result = { reaped: null, retiredLinks: null };
    try {
      result.reaped = await reap({ db, userId: uid, now });
      out.reaped = result.reaped;
    } catch (err) {
      out.errors.push({ stage: 'reap', error: describeError(err) });
      log.error('proactive_reap_unexpected', { user_id: uid, error: describeError(err) });
    }
    if (typeof db.retireUnsafeTelegramLinks === 'function') {
      try {
        result.retiredLinks = await db.retireUnsafeTelegramLinks();
      } catch (err) {
        out.errors.push({ stage: 'retire_unsafe_links', error: describeError(err) });
        log.error('retire_unsafe_links_unexpected', {
          user_id: uid, error: describeError(err),
        });
      }
    }
    out.maintenance = result;
    return result;
  };

  // ---------------------------------------------------------------------
  // 0) 純 DB 狀態維護（R2-M-06）
  //
  // ## 為什麼一定要在最前面、而且無條件
  //
  // 這一段完全不需要 WHOOP token，也不需要能送 Telegram —— 它只是把
  // 資料庫裡的狀態機推向終局（過期的追問、卡住的主動事件、不安全的
  // Telegram 綁定）。
  //
  // 舊版把它放在流程中段與尾端，於是兩條路徑會整個跳過它：
  //   - WHOOP 授權失敗 → `return out`（在 reaper 之前）
  //   - 沒有 Telegram 綁定 → `return out`（更早）
  //
  // 實測確認：兩種情況下 reaped 都是 null、事件的 outcome 永遠停在 NULL，
  // 而 Guardian 每 12 小時就誤報一次「有事件卡住」—— 而且 WHOOP 一旦
  // 掛久一點，那個假警報就永遠不會消失。
  //
  // 收斂本來就該在 WHOOP 中斷期間繼續進行。所以它現在是流程的**第一步**，
  // 而且不在任何 early return 之後。
  // ---------------------------------------------------------------------
  if (!readinessOnly) await traceExecutionOperation('USER_MAINTENANCE',()=>runMaintenance());

  // 1) 這個使用者的 Telegram 目的地。沒有綁定就不能發報告（也不該亂發）。
  const chatId = await db.getActiveChatIdForUser(uid, { expectedLifecycleGeneration });
  if (!chatId) {
    out.skipped = 'no_active_telegram_link';
    log.warn('user_skipped_no_telegram', { user_id: uid });
    return out;
  }

  // The target user's durable choice is the only presentation authority.
  // A legacy account stays UNSET until its owner chooses a language.
  if (typeof db.getLocale !== 'function' && db.raw) throw new Error('LOCALIZATION_STORE_UNAVAILABLE');
  const locale = typeof db.getLocale === 'function' ? await db.getLocale(uid) : 'zh-TW';
  if (readinessOnly && !locale) { out.skipped = 'locale_unset'; return out; }
  if (!locale) {
    if (await db.claimLocalePrompt(uid, { now })) {
      const selectorTelegram = withDeliveryAuthorization(makeTelegram({
        botToken: env.telegramBotToken, chatId, dryRun: env.dryRun, db,
        errorScope: userScope(uid),
      }), async () => Boolean(await db.getActiveChatIdForUser(uid,
        { expectedLifecycleGeneration }).catch(() => null)),
      { userId: uid, expectedLifecycleGeneration });
      try {
        if (!await db.getLocale(uid)) {
          const sent = await selectorTelegram.send(LANGUAGE_SELECTOR);
          if (sent?.suppressed) await db.releaseLocalePrompt(uid);
        }
      } catch (err) {
        await db.releaseLocalePrompt(uid);
        log.warn('locale_prompt_send_failed', { user_id: uid, error: describeError(err) });
      }
    }
    out.skipped = 'locale_unset';
  }

  // 每個使用者一個 telegram client：chat 綁死，錯誤通知也 scope 到這個人。
  //
  // ★ v17：再包一層**送出時**的帳號授權（§27）。日報／週報／主動訊息全部
  // 經過同一個 send，所以這一層就涵蓋了這一輪所有的健康遞送。
  const telegram = withDeliveryAuthorization(
    makeTelegram({
      botToken: env.telegramBotToken,
      chatId,
      dryRun: env.dryRun,
      db,
      errorScope: userScope(uid),
      locale: locale ?? 'zh-TW',
    }),
    async () => String(await db.getActiveChatIdForUser(uid, { expectedLifecycleGeneration }).catch(() => null))===String(chatId),
    { userId: uid, expectedLifecycleGeneration },
  );


  // 2) per-user due 判斷（用他自己的時區）
  //
  // ⚠️ V1.1：報告排程與資料新鮮度是**兩件獨立的事**。
  //
  // 舊版只問「有沒有報告要發」，沒有就整個 return —— 於是每天日報送出之後
  // 的那十幾個小時，WHOOP 同步與主動代理**一次都不會跑**。後果是 WHOOP
  // 的事後改分／補值要等到隔天才會被看到，而主動代理的指紋變更偵測
  // （它存在的理由就是為了抓「sleep 先進來、recovery 稍後才被評分」）
  // 根本沒有機會觸發。
  //
  // 「報告不用發」不等於「健康資料不需要更新」。
  const prepareDue=async overlap=>{
    if (readinessOnly) {
      const today=localDate(now,tz);
      const sent=await db.isSent(uid,'daily',today);
      const claim=sent?null:await db.getClaim(uid,'daily',today);
      // A terminal or possibly accepted current occasion needs no WHOOP or AI.
      // Yesterday remains governed by runDaily's canonical wake health date.
      const dailySettled=sent||Boolean(claim?.telegramSentAt)||['DELIVERY_STARTED','AMBIGUOUS','SENT'].includes(claim?.deliveryState);
      return [{today,dailySettled,weeklyDue:false,anythingDue:!dailySettled},false,null];
    }
    const reads=[()=>dueForUser({db,userId:uid,timezone:tz,now}),()=>isSyncDue({db,userId:uid,now}).catch(()=>true),
      ()=>productionMaintenance&&typeof db.getAllReconciliationState==='function'
        ?automaticFastReconciliationDue({db,userId:uid,now}).then(value=>({value}),error=>({error})):null];
    if(overlap)return settledReadPreparation(reads);
    const results=[];for(const read of reads)results.push(await read());return results;
  };
  const [due,syncDue,fastDue]=await prepareReadOnly(db,()=>prepareDue(true),()=>prepareDue(false));
  if(deps.morning&&await deps.morning.settled(uid,due.today)){due.dailySettled=true;due.anythingDue=due.weeklyDue;}
  out.syncDue = syncDue;
  let reconciliationPlan = { due: false, dueResources: [] };
  if (productionMaintenance && typeof db.getAllReconciliationState === 'function') {
    try {
      if(fastDue.error)throw fastDue.error;
      reconciliationPlan = fastDue.value;
      out.reconciliation = summarizeFastReconciliation(reconciliationPlan);
    } catch (err) {
      out.errors.push({stage:'fast_reconciliation_due',error:describeError(err)});
      out.reconciliation = {
        due: null, dueResources: [], attempted: 0, completed: 0, partial: 0,
        failed: 0, fenced: 0, deferred: 1, discrepancies: 0,
        status: 'due_check_failed',
      };
      log.warn('fast_reconciliation_due_check_failed', {
        user_id: uid, error: describeError(err),
      });
    }
  }

  log.info('due_check', {
    user_id: uid, timezone: tz, local_date: due.today, week_key: due.weekKey,
    daily_settled: due.dailySettled, weekly_due: due.weeklyDue,
    reports_due: due.anythingDue, sync_due: syncDue,
    fast_reconciliation_due: reconciliationPlan.due,
  });

  // 報告不用發、資料也還在節流窗內 → 乾淨的 no-op。
  // 刻意在拿 WHOOP token **之前** 就返回：這一輪完全不碰 WHOOP。
  const resumedSync=currentDurableExecution()?.syncContinuation&&currentDurableExecution().claim.generation>1;
  if ((!locale || !due.anythingDue) && !syncDue && !reconciliationPlan.due&&!resumedSync) {
    if (locale) out.skipped = 'nothing_due';
    out.sync = {outcome:'NO_NEW_DATA_SUCCESS',complete:true,resources:[],processed:0};
    return out;
  }

  // 3) 這個使用者的 WHOOP client（token 與 refresh lease 都綁 uid）
  const whoop = makeWhoop({
    db,
    userId: uid,
    clientId: env.whoopClientId,
    clientSecret: env.whoopClientSecret,
    // ★ R3 / R2-FG-01：例行 refresh 也屬於這一輪的帳號啟用期。
    expectedLifecycleGeneration,
    requestSignal: deps.executionBudget?.signal, requestDeadlineAt: deps.executionBudget?.deadlineAt,
  });
  try {
    // 先把 token 準備好（序列化 refresh，避免後面平行請求同時 refresh）
    await traceExecutionOperation('WHOOP_AUTH',()=>whoop.getAccessToken());
    // ★ M-08：拿得到 token 就代表授權已經恢復。把累積的失敗紀錄清掉，
    // 否則 Guardian 會靠著那個永遠不會被清的 hits 計數，每 12 小時
    // 重複通知「需要重新授權」——直到天荒地老。
    if (typeof db.clearUserErrorNotify === 'function') {
      try {
        await db.clearUserErrorNotify(uid, 'whoop_auth', { expectedLifecycleGeneration });
      } catch (err) {
        // 清不掉不影響這一輪的任何事，只是 Guardian 可能晚一輪才安靜
        log.warn('whoop_auth_recovery_clear_failed', {
          user_id: uid, error: describeError(err),
        });
      }
    }
  } catch (err) {
    // Transport/deadline failures do not prove that authorization is broken.
    out.errors.push({ stage: 'whoop_auth', error: describeError(err) });
    let code=err?.code;try{deps.executionBudget?.assert();}catch(error){code=error.code;}
    const outcome=code==='SYNC_CANCELLED'?'CANCELLED':['SYNC_TIMEOUT','WHOOP_MAINTENANCE_DEADLINE'].includes(code)?'TIMEOUT':'AUTH_FAILED';
    out.sync = { outcome, complete: false, resources: [] };
    log.error('user_whoop_auth_failed', { user_id: uid, error: describeError(err) });
    if (locale&&outcome==='AUTH_FAILED') await telegram.notifyError('whoop_auth', t(locale, 'error.authorization'));
    return out;
  }

  const source = makeSource({ whoop, now, ...(readinessOnly||deps.morning?.eligible(uid)?{pollMaxPages:2}:{}) });
  // 傳 db + userId 進去才會把 ai_usage 記在這個人身上
  const coach = makeCoach({
    apiKey: env.openrouterApiKey, model: env.openrouterModel, db, userId: uid,
  });
  let morningSync=null;
  const prepareMorningSources=readinessOnly?undefined:async()=>{
    const inputOptions={db,userId:uid,timezone:tz,expectedLifecycleGeneration};
    const inputProof=await captureWhoopInput(inputOptions);
    // Reuse the original writer/receipts/lease/generation/authorization fences.
    // A due report needs the newest required sources even inside the normal
    // background throttle window. The later sync excludes these resources.
    morningSync=await traceExecutionOperation('WHOOP_SYNC',()=>makeSync({whoop,db,userId:uid,timezone:tz,
      expectedLifecycleGeneration,now}).syncAll({force:true,resources:MORNING_RESOURCES}));
    out.sync=summarizeSync(morningSync.resources);
    if(!morningSync.complete)return null;
    await assertWhoopInput(inputOptions,inputProof);
    const bound=typeof coach.bindSnapshot==='function'?await coach.bindSnapshot():coach;
    const history=await readMorningHistory({db,userId:uid,timezone:tz,now});
    await bound.assertSnapshot?.();
    await assertWhoopInput(inputOptions,inputProof);
    return {history,coach:bound};
  };
  const ctx = {
    db, userId: uid, source, coach, telegram, timezone: tz, locale, now,keys:deps.phase4AuthorityKeys,bodyEnergy:deps.bodyEnergy,presentationClock:deps.presentationClock,morningSnapshot:deps.morningSnapshot,
    // ★ R2：這一輪的帳號啟用世代，往下帶進報告認領與遞送授權。
    expectedLifecycleGeneration,
    prepareMorningSources,
  };

  if (await stopHealth()) return out;
  if(yieldUser())return out;

  // ---- daily ----
  // 報告的條件維持原樣（health_date 去重 + report_claims），完全沒有放寬。
  if (locale && !due.dailySettled) {
    try {
      out.daily = await traceExecutionOperation('DAILY_REPORT',async()=>await deps.morning?.daily(ctx)??daily(ctx));
      if (readinessOnly && out.daily?.status === 'delivery_ambiguous' && out.daily.newAmbiguity !== false) {
        out.errors.push({stage: 'daily', error: 'delivery_ambiguous'});
      }
    } catch (err) {
      if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
      out.errors.push({ stage: 'daily', error: describeError(err) });
      log.error('daily_failed', {
        user_id: uid, error: describeError(err), stack: err?.stack?.split('\n').slice(0, 4),
      });
      if (locale) await telegram.notifyError('daily_report', t(locale, 'error.daily'));
    }
  }

  if (await stopHealth(out.daily)) return out;
  if(morningSync&&!morningSync.complete)return out;
  if (readinessOnly) return out;
  if(yieldUser())return out;

  // ---- weekly（不因為 daily 的結果而跳過）----
  if (locale && due.weeklyDue) {
    try {
      out.weekly = await traceExecutionOperation('WEEKLY_REPORT',()=>weekly(ctx));
    } catch (err) {
      if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
      out.errors.push({ stage: 'weekly', error: describeError(err) });
      log.error('weekly_failed', {
        user_id: uid, error: describeError(err), stack: err?.stack?.split('\n').slice(0, 4),
      });
      if (locale) await telegram.notifyError('weekly_report', t(locale, 'error.weekly'));
    }
  }

  if (await stopHealth(out.weekly)) return out;
  if(yieldUser())return out;

  // ---- 長期資料同步 ----
  // 已準備晨報時只同步剩餘資源；其他情況保留原本的完整同步。
  // 這裡**不**再看報告有沒有要發——syncAll 內部本來就有 per-resource 節流
  // （resourceSyncDue），它才是節流的權威。上面的 syncDue 只用來決定
  // 「這一輪要不要為了同步而去拿 token」，不重複做逐一 resource 的判斷。
  try {
    const remainingSync = await traceExecutionOperation('WHOOP_SYNC',()=>makeSync({
      whoop, db, userId: uid, timezone: tz, expectedLifecycleGeneration, now,
    }).syncAll(morningSync?{resources:WHOOP_SYNC.RESOURCES.filter(resource=>!MORNING_RESOURCES.includes(resource))}:undefined));
    out.sync=morningSync?summarizeSync([...morningSync.resources,...remainingSync.resources]):remainingSync;
  } catch (err) {
    if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
    out.errors.push({ stage: 'sync', error: describeError(err) });
    log.error('sync_unexpected', { user_id: uid, error: describeError(err) });
  }

  if (await stopHealth(out.sync)) return out;
  if(yieldUser())return out;

  // ---- V1.2 production activation：低頻、FAST-only 對帳 -----------------
  // 正常 incremental sync 仍是主要新鮮度路徑；對帳在它之後驗證與修復分歧。
  // 報告沿用既有的優先順序，已在同步之前完成，所以 retryable 對帳失敗不會
  // 阻擋例行報告。DEEP 不在 canonical scheduler 裡，仍由管理者手動觸發。
  if (productionMaintenance && reconciliationPlan.due) {
    try {
      const reconciliationResults = await traceExecutionOperation('FAST_RECONCILIATION',()=>makeReconciler({
        db, whoop, userId: uid, timezone: tz, expectedLifecycleGeneration,
        now: deps.reconcileNow ?? (() => new Date()),
        windowNow: currentDurableExecution()?now:null,
      }).reconcileAll({
        resources: reconciliationPlan.dueResources,
        includeDeep: false,
      }));
      out.reconciliation = summarizeFastReconciliation(
        reconciliationPlan, reconciliationResults,
      );
      log.info('fast_reconciliation_finished', {
        user_id: uid,
        due: out.reconciliation.due,
        attempted: out.reconciliation.attempted,
        completed: out.reconciliation.completed,
        partial: out.reconciliation.partial,
        failed: out.reconciliation.failed,
        deferred: out.reconciliation.deferred,
        discrepancies: out.reconciliation.discrepancies,
      });
    } catch (err) {
      // 最後一道隔離：對帳引擎本身會把預期失敗結案；即使這裡有未預期錯誤，
      // 也不回頭破壞已完成的同步／報告，下一輪仍會依 durable state 重試。
      out.reconciliation = {
        ...summarizeFastReconciliation(reconciliationPlan),
        failed: 1, status: 'unexpected_failure', error: describeError(err),
      };
      log.error('fast_reconciliation_unexpected', {
        user_id: uid, error: describeError(err),
      });
    }
  }

  if (await stopHealth(out.reconciliation)) return out;
  if(yieldUser())return out;

  // ---- Proactive Agent（PA3）----
  // 在 sync 之後跑：只有這次 sync 真的帶來新的 health_date 才會做任何事
  // （checkAndAct 內部自己比對游標）。一個使用者的訊號偵測失敗絕不影響
  // 他的日報/週報已經送出的結果，也不影響其他使用者。
  try {
    if (locale) out.proactive = await traceExecutionOperation('PROACTIVE',()=>proactive({
      db, userId: uid, timezone: tz, locale, telegram, chatId, expectedLifecycleGeneration, now, proactiveJournal:deps.stage7ProactiveJournal,
    }));
  } catch (err) {
    if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
    out.errors.push({ stage: 'proactive', error: describeError(err) });
    log.error('proactive_unexpected', { user_id: uid, error: describeError(err) });
  }

  if (await stopHealth(out.proactive)) return out;
  if(yieldUser({reserveMs:15_000}))return out;

  // ---- 預測生產迴圈（V1.1 Phase 10）----
  // 訓練 → 時序評估 → 對照樸素基準線 → 存模型 → 產生候選預測 → 回填實際值。
  // **發布仍然是關著的**：品質門檻尚未設定，所以不會有任何預測數字被拿給
  // 使用者看。照樣算、照樣存是刻意的——不存就永遠不會有記分卡，也就永遠
  // 沒有資料能證明模型好不好，於是永遠不可能從「不合格」畢業。
  //
  // 放在 sync 之後：要用剛同步進來的資料。放在 proactive 之後：主動訊息
  // 比預測重要，預測失敗絕不能影響它。
  // ⚠️ F-02：預測與 Healthspan 是**兩個互相獨立的選配能力**，各自要有自己的
  // 錯誤邊界。它們以前共用一個 try/catch，所以預測一炸，Healthspan 就整個
  // 不會執行——而且只會留下一筆 `prediction` 錯誤，看 log 的人根本不會發現
  // Healthspan 從此再也沒有盤點過。
  //
  // 共用的只有「準備輸入」（錨點日期、daily_metrics、capability）。那一段
  // 失敗時兩者都做不了，所以它有自己的邊界與自己的 stage 名稱。
  let analysisInputs = null;
  try {
    const prepareAnalysis=async overlap=>{
    const anchor = (await db.coverage(uid))?.last_date ?? null;
    if (anchor) {
      const rows=()=>loadDailyMetrics({
        db, userId: uid, timezone: tz, from: addDays(anchor, -PREDICTION_LOOKBACK_DAYS), to: anchor,
      });
      // capability 接線：目標指標**已經證實**拿不到時，成熟度是
      // UNSUPPORTED 而不是「資料還在累積」。查不到 capability（還沒 probe）
      // 一律當成 null → 繼續走樣本數邏輯，絕不誤判成不支援。
      const capabilities=()=>db.getCapabilities(uid).catch(()=>({}));
      const [predRows,caps]=overlap?await settledReadPreparation([rows,capabilities]):[await rows(),await capabilities()];
      return { anchor, predRows, caps };
    }
    return null;
    };
    analysisInputs = await traceExecutionOperation('ANALYSIS_INPUTS',()=>prepareReadOnly(db,()=>prepareAnalysis(true),()=>prepareAnalysis(false)));
  } catch (err) {
    if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
    out.errors.push({ stage: 'analysis_inputs', error: describeError(err) });
    log.error('analysis_inputs_failed', { user_id: uid, error: describeError(err) });
  }

  if (await stopHealth()) return out;
  if(yieldUser({reserveMs:15_000}))return out;
  const outputDb = lifecycleOutputDb(db, { userId: uid, expectedLifecycleGeneration, writers: SCHEDULED_OUTPUT_WRITERS });

  // ---- 預測生產迴圈（V1.1 Phase 10）----
  if (analysisInputs) {
    try {
      const targetStatus = capabilityStatusForField('recovery', analysisInputs.caps);
      out.prediction = await traceExecutionOperation('PREDICTION',()=>predictionCycle({
        db: outputDb,
        userId: uid,
        rows: analysisInputs.predRows,
        anchorDate: analysisInputs.anchor,
        capabilityUnavailable: isKnownUnavailable(targetStatus),
        now,
      }));
    } catch (err) {
      if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
      out.errors.push({ stage: 'prediction', error: describeError(err) });
      log.error('prediction_unexpected', { user_id: uid, error: describeError(err) });
    }
  }

  if (await stopHealth(out.prediction)) return out;
  if(yieldUser({reserveMs:15_000}))return out;

  // ---- Personal Healthspan 盤點（V1.1 Phase 12）----
  // snapshotContributors 以前沒有任何生產呼叫端，兩張 healthspan 表
  // 在正常運作下永遠是空的。現在每輪盤點一次。
  // **分數永遠寫 null**——沒有經過驗證的權重，那是正確答案不是待辦。
  //
  // 自己的 try/catch：預測失敗絕不影響這裡，這裡失敗也絕不回頭影響
  // 已經算好的 out.prediction。
  if (analysisInputs) {
    try {
      out.healthspan = await traceExecutionOperation('HEALTHSPAN',()=>healthspan({
        db: outputDb,
        userId: uid,
        rows: analysisInputs.predRows,
        endDate: analysisInputs.anchor,
        capabilities: analysisInputs.caps,
        now,
      }));
    } catch (err) {
      if (lifecycleRejected(err)) { out.skipped = 'account_inactive'; return out; }
      out.errors.push({ stage: 'healthspan', error: describeError(err) });
      log.error('healthspan_unexpected', { user_id: uid, error: describeError(err) });
    }
  }

  // ---- 過期主動問題的收割（V1.1 Phase 5）----
  // 「問了但使用者從此沒再傳任何訊息」以前會永遠停在 OPEN、事件的 outcome
  // 永遠是 NULL。這一步把它收成 EXPIRED + NO_RESPONSE，讓「被無視」變成
  // 資料上真的存在的事實——那是之後要調 TTL 唯一能依據的東西。
  if(deps.stage8SyncUserIds?.includes(uid)&&out.sync&&summarizeSync(out.sync.resources??out.sync).complete)try{await recordStage8SyncSubject({db,userId:uid,sync:out.sync});}catch(error){log.warn('stage8_sync_subject_fenced',{code:error.code??'STAGE8_SYNC_SUBJECT_FAILED'});}
  return out;
}

export async function runBriefing({ now = new Date(), deps = {}, triggerSource = 'manual', executionPhase='SYNC' } = {}) {
 requireRecoveryScope('scheduler');
  if(executionPhase!=='SYNC')throw new Error('EXECUTION_PHASE_INVALID');
  requireTriggerSource(triggerSource);
  const { guardian = runGuardian } = deps;
  if (!deps.env) loadDotEnvIfPresent();
  const env = deps.env ?? loadEnv();

  log.info('run_start', {
    utc: now.toISOString(),
    trigger_source: triggerSource,
    bootstrap_timezone: env.timezone,
    dry_run: env.dryRun,
    max_user_concurrency: env.maxUserConcurrency,
  });

  const authorityKeys = deps.phase4AuthorityKeys ?? ((!deps.db
    || !deps.bodyEnergy&&(bodyEnergyConfiguration(process.env).publication==='on'||onDemandBodyEnabled(process.env)))
    ? phase4AuthorityKeys(process.env) : undefined);
  if(process.env.PHASE4_EXECUTION_PROFILE===SCHEMA_TRANSITION_PROFILE)assertSchemaTransitionProfile(process.env);
  const db = deps.db ?? createDb({ url: env.tursoUrl, authToken: env.tursoToken,
    phase4Keys: authorityKeys,runtimeProfile:schemaTransitionRuntimeProfileFor({environment:process.env,keys:authorityKeys}) });

  // 系統層 telegram：只用於「基礎設施故障」通知（Turso 掛了、找不到任何使用者）。
  // chat 用 bootstrap 的 TELEGRAM_CHAT_ID —— 這是唯一還會用到那個 env 的地方。
  const systemTelegram = createTelegram({
    botToken: env.telegramBotToken,
    chatId: env.telegramChatId,
    dryRun: env.dryRun,
    db,
    errorScope: GLOBAL_SCOPE,
  });

  const summary = {
    users: 0, ok: 0, failed: 0, skipped: 0, perUser: [], errors: [], guardian: null,
    schedulerWatchdog: null, outcome: null, runState: null, webhookDrain: null, phase4Stage6: null,
    fastReconciliation: {
      dueUsers: 0, attempted: 0, completed: 0, partial: 0,
      failed: 0, fenced: 0, deferred: 0, discrepancies: 0,
    },
  };

  try {
    if (deps.runtimeAdmission) requireRuntimeConnection(db.raw,deps.runtimeAdmission,db.transaction);
    else if (typeof db.admitRuntime === 'function') requireRuntimeConnection(db.raw,await db.admitRuntime({source:triggerSource}),db.transaction);
    else if (db.raw) throw new Error('PHASE4_RUNTIME_ADMISSION_REQUIRED');
    if(authorityKeys)deps={...deps,phase4AuthorityKeys:authorityKeys};
    if(db.raw&&authorityKeys&&!deps.morningSnapshot)deps={...deps,morningSnapshot:createMorningSnapshotStore({db,keys:authorityKeys})};
    // Body display prepares independently from Beta presentation. A pending
    // empirical registration never enables numeric output or new live workers.
    if(!deps.bodyEnergy&&db.raw&&(bodyEnergyConfiguration(process.env).publication==='on'||onDemandBodyEnabled(process.env))){
      const bodyRuntime=await createBodyEnergyRuntime({db,keys:authorityKeys,
        admission:deps.runtimeAdmission,environment:process.env,env});
      deps={...deps,bodyEnergy:bodyRuntime.bodyEnergy};
    }
    if(!deps.morning&&db.raw&&process.env.STAGE8_MORNING_BRIEF==='on')deps={...deps,morning:await createStage8MorningRuntime({db,keys:authorityKeys,environment:process.env,env,admission:deps.runtimeAdmission,now:deps.presentationClock})};
    if(!deps.stage7ProactiveJournal&&db.raw&&process.env.STAGE7_COMPANION==='on'){
      const companion=await createStage7Runtime({db,keys:authorityKeys,environment:process.env,env,admission:deps.runtimeAdmission});
      deps={...deps,stage7ProactiveJournal:companion.sendProactiveJournal};
    }
    // In-memory injected runners have no database schema or migration path.

    // ---- V1.2 production activation：scheduler-owned webhook drain -------
    // Cloudflare 主排程與 GitHub 備援都走 runBriefing，所以共享這一份實作。
    // 即使 ingress 目前關閉，已經耐久收下的 backlog 仍會被處理；一輪同時受
    // WHOOP_WEBHOOK.DRAIN_BATCH 與 DRAIN_BUDGET_MS 約束。單一慢／poison event
    // 由 deadline 與既有 retry/terminal state 隔離，不會擋住 onboarding 或排程。
    if (deps.drainWebhook || typeof db.claimWhoopEvent === 'function') {
      try {
        const clients = new Map();
        const whoopFor = deps.webhookWhoopFor ?? ((userId, {
          expectedLifecycleGeneration = null, maintenance = null,
        } = {}) => {
          const key = `${userId}:${expectedLifecycleGeneration ?? 'none'}`;
          if (!clients.has(key)) {
            clients.set(key, createWhoopClient({
              db, userId, clientId: env.whoopClientId, clientSecret: env.whoopClientSecret,
              expectedLifecycleGeneration,
              requestSignal: maintenance?.signal ?? null,
              requestDeadlineAt: maintenance?.deadlineAt ?? null,
            }));
          }
          return clients.get(key);
        });
        const drained = await traceExecutionOperation('WEBHOOK_DRAIN',()=>(deps.drainWebhook ?? drainWhoopWebhookEvents)({
          db,
          whoopFor,
          owner: deps.webhookDrainOwner
            ?? `scheduler:${triggerSource}:${process.pid}:${randomUUID()}`,
          now: deps.maintenanceNow ?? (() => new Date()),
        }));
        summary.webhookDrain = { status: 'completed', ...drained };
        log.info('scheduled_webhook_drain_finished', {
          claimed: drained.claimed,
          processed: drained.processed,
          ignored: drained.ignored,
          retryable: drained.retryable,
          failed: drained.failed,
          remaining: drained.remaining,
          budget_exhausted: drained.budgetExhausted,
        });
      } catch (err) {
        summary.webhookDrain = { status: 'failed', error: describeError(err) };
        log.error('scheduled_webhook_drain_failed', { error: describeError(err) });
      }
    }

    // 運維提醒：GitHub 滿 60 天無 commit 會停用排程。系統層，不屬於任何使用者。
    await traceExecutionOperation('SYSTEM_MAINTENANCE',()=>checkRepoFreshness({
      db, telegram: systemTelegram, now, lastCommitAt: env.repoLastCommitAt,
    }));

    // ---- V1.2 Phase 3.5：任何還沒有上線狀態的使用者 → 依證據補一列 ------
    //
    // 遷移只覆蓋「遷移當下存在」的人；之後用 CLI 建出來的使用者仍然沒有列，
    // 而「沒有列」不等於 READY（F02）。這一步冪等、便宜，而且讓設定完整的
    // 使用者在**這一輪**就能被排程，不完整的仍然拿到真實狀態。
    try {
      if (typeof db.ensureOnboardingDerivedForAll === 'function') {
        await traceExecutionOperation('SYSTEM_MAINTENANCE',()=>db.ensureOnboardingDerivedForAll({ now }));
      }
    } catch (err) {
      log.error('onboarding_backfill_failed', { error: describeError(err) });
    }

    // ---- V1.2 Phase 3.5：接手還沒走完的自助上線 ------------------------
    //
    // OAuth 回呼之後的 bootstrap（初次同步 + capability）刻意是非同步的：
    // 那個程序可能在半路被回收。排程器每一輪都把還卡著的人往前推一格，
    // 所以「授權完成但沒人接著做」不可能發生。有上限、永遠不拋錯。
    try {
      const resumed = await traceExecutionOperation('ONBOARDING',()=>(deps.resumeOnboarding ?? resumeOnboarding)({ db, env, now: () => now,
        deps: {...deps.onboarding, onSyncResults: results => {
          summary.syncResults ??= []; summary.syncResults.push(summarizeSync(results));
        }},
      }));
      if (resumed.length) {
        summary.onboardingResumed = resumed.map((r) => ({ userId: r.userId, result: r.result }));
        if(resumed.some(r=>!['READY','SKIPPED','ACCOUNT_INACTIVE'].includes(r.result))) {
          summary.syncResults ??= [];summary.syncResults.push({outcome:'PARTIAL',complete:false});
        }
        log.info('onboarding_resumed', { count: resumed.length });
      }
    } catch (err) {
      log.error('onboarding_resume_unexpected', { error: describeError(err) });
      summary.syncResults ??= [];summary.syncResults.push({outcome:'PARTIAL',complete:false});
    }

    // ★ 排程只看**上線走完**的使用者（Phase 3.5）。
    //
    // 一個剛按下 /start、連時區都還沒選的人不該收到「今天沒有資料」的日報 ——
    // 那不是服務，那是雜訊。Phase 3.5 之前就存在的使用者沒有上線列，
    // 一律視為 READY，所以既有的正式使用者完全不受影響。
    const users = typeof db.listSchedulableUsers === 'function'
      ? await db.listSchedulableUsers({ activeStatus: USER_STATUS.ACTIVE })
      : await db.listActiveUsers();
    summary.users = users.length;
    if (!users.length) {
      log.warn('run_no_active_users', {});
    }

    const runUser = deps.runUser ?? runForUser;
    const results = await mapWithConcurrency(
      users,
      env.maxUserConcurrency,
      (user) => {
        deps.executionBudget?.assert();
        return runUser({db, env, user, now, deps, productionMaintenance: true});
      },
    );

    summary.syncYieldSafe=true;
    summary.dailyDeferredBody=0;
    for (const [i, r] of results.entries()) {
      const uid = users[i].id;
      if (r.ok) {
        const v = r.value;
        if(v.daily?.status==='DAILY_DEFERRED_BODY')summary.dailyDeferredBody++;
        const sync = v.sync?.outcome ? v.sync : summarizeSync(v.sync);
        // Nothing due/locale-unset can be a legitimate sync no-op only when the
        // per-user path explicitly proved throttling; unknown results fail closed.
        const syncOk = syncAuthorizesDrain(sync);
        if([v.daily?.status,v.weekly?.status].some(status=>['claim_busy','claim_lost'].includes(status)))
          summary.coordinationPending=true;
        summary.syncResults ??= []; summary.syncResults.push(sync);

        const reconciliation = v.reconciliation ?? null;
        const {unsafe: reportUnsafe, failed: reportFailed} = reportFailureForTick(v.daily, v.weekly);
        if(v.errors.length||reportUnsafe||sync.resources?.some(resource=>!['ok','throttled','scope_missing'].includes(resource.status))
          ||reconciliation?.failed||reconciliation?.fenced||reconciliation?.results?.some(result=>['backoff','claim_busy'].includes(result.reason)))summary.syncYieldSafe=false;
        if(reconciliation?.due&&reconciliation.complete!==true)summary.fastIncomplete=true;
        summary.perUser.push({
          userId: uid,
          daily: v.daily?.status ?? 'not_run',
          weekly: v.weekly?.status ?? 'not_run',
          skipped: v.skipped,
          errors: v.errors.length,
          reconciliation,
        });
        if (reconciliation) {
          if (reconciliation.due) summary.fastReconciliation.dueUsers += 1;
          for (const key of [
            'attempted', 'completed', 'partial', 'failed',
            'fenced', 'deferred', 'discrepancies',
          ]) {
            summary.fastReconciliation[key] += Number(reconciliation[key] ?? 0);
          }
        }
        if (v.skipped) summary.skipped += 1;
        if(v.deferred)summary.syncYieldRequested=true;
        if (v.errors.length || reportFailed||!syncOk||v.deferred||reconciliation?.due&&reconciliation.complete!==true) summary.failed += 1;
        else summary.ok += 1;
      } else {
        summary.syncYieldSafe=false;
        summary.failed += 1;
        if (r.error?.code === 'SYNC_SCOPE_BUSY') summary.coordinationPending = true;
        summary.errors.push({ userId: uid, error: describeError(r.error) });
        summary.perUser.push({ userId: uid, fatal: describeError(r.error) });
        log.error('user_run_fatal', { user_id: uid, error: describeError(r.error) });
      }
    }
    summary.syncOutcome = aggregateSyncOutcome(summary.syncResults, {failed: summary.failed});
    summary.syncComplete = summary.failed === 0 && summary.errors.length === 0
      && syncAuthorizesDrain({outcome:summary.syncOutcome});
    if(summary.syncYieldRequested||summary.fastIncomplete){
      summary.syncComplete=false;
      if(syncAuthorizesDrain({outcome:summary.syncOutcome})||summary.syncOutcome==='PARTIAL')summary.syncOutcome='PARTIAL';
    }
    // ---- 供應商存活 vs 每個使用者的結果，是兩件事 ----
    //
    // 之前只要有任何一個使用者失敗就整輪不寫 heartbeat。一個使用者 token 過期，
    // 就會讓排程器在監看眼中「死掉」，然後對等監看開始發假的離線警報 ——
    // 而排程器其實每 10 分鐘都準時跑到。
    //
    // 所以分開記：
    //   run_state  觸發與服務本身有沒有走完一輪（= 存活）
    //   outcome    這一輪對使用者做了什麼（= 業務結果）
    //
    // 只有「全部使用者都失敗」才代表這個供應商實際上什麼也做不到，那時才
    // 不算存活。部分失敗仍然是活著的排程器，由 guardian 去處理個別使用者。
    // SYNC preserves ordinary reports. Stage 6 and Beta presentation are owned
    // exclusively by the authenticated STAGE6_DRAIN phase.
    summary.phase4Stage6={outcome:'NOT_ENTERED',triggerSource};
    const attempted = users.length;
    const failed = summary.failed;
    summary.outcome = attempted === 0 ? 'nothing_due'
      : failed === 0 ? 'completed'
        : failed === attempted ? 'all_users_failed' : 'partial_failure';
    summary.runState = summary.outcome === 'all_users_failed' ? 'unhealthy' : 'alive';
    // ---- 運維心跳（V1.1 Phase 9）----
    // 「這一輪 cron 真的跑完了」是系統裡唯一沒有任何地方記錄的事實，
    // 而 cron 死掉時是**安靜地**死（沒有 run 就沒有錯誤通知）。
    // 記在成功跑完所有使用者之後，所以它代表的是「整輪走到底」。
    try {
      const component = triggerSource === 'cloudflare'
        ? HEARTBEAT_COMPONENT.CLOUDFLARE : HEARTBEAT_COMPONENT.GITHUB;
      // heartbeat = 這個供應商還活著。全員失敗時才不寫（那時它確實沒產出）。
      if (summary.runState === 'alive' && ['cloudflare','github'].includes(triggerSource)) {
        const detail = `outcome=${summary.outcome};users=${attempted};failed=${failed}`;
        await db.recordHeartbeat(GLOBAL_SCOPE, component, { detail, now });
        await db.recordHeartbeat(GLOBAL_SCOPE, HEARTBEAT_COMPONENT.CRON, {
          detail: `source=${triggerSource};${detail}`, now,
        });
      }
    } catch (err) {
      log.warn('heartbeat_failed', { error: describeError(err) });
    }

    if (users.length) {
      summary.schedulerWatchdog = await traceExecutionOperation('SYSTEM_MAINTENANCE',()=>checkPeerScheduler({
        db, source: triggerSource, systemTelegram, now,
      }));
    }

    // ---- System Guardian（V1.1 Phase 9）----
    // 只看已經持久化的事實 → 判斷 →（必要時）發一則 Telegram。
    // 健康時完全靜默。絕不修改任何東西。自己吞掉所有錯誤。
    try {
      if (users.length) {
        summary.guardian = await traceExecutionOperation('SYSTEM_MAINTENANCE',()=>guardian({
          db,
          systemTelegram,
          makeTelegram: ({ chatId, errorScope }) => (deps.makeTelegram ?? createTelegram)({
            botToken: env.telegramBotToken,
            chatId,
            dryRun: env.dryRun,
            db,
            errorScope,
          }),
          now,
        }));
      }
    } catch (err) {
      log.error('guardian_unexpected', { error: describeError(err) });
    }

  } catch (err) {
    // 基礎設施層失敗（Turso / 環境變數）→ 全域 scope
    summary.errors.push({ stage: 'bootstrap', error: describeError(err) });
    log.error('run_failed', {
      error: describeError(err), stack: err?.stack?.split('\n').slice(0, 4),
    });
    await systemTelegram.notifyError('bootstrap', describeError(err));
  } finally {
    try {
      if (!deps.keepConnectionOpen) await db.close();
    } catch { /* 關連線失敗不影響結果 */ }
  }

  log.info('run_done', {
    users: summary.users, ok: summary.ok, failed: summary.failed,
    skipped: summary.skipped, errors: summary.errors.length,
  });
  summary.syncYieldSafe=summary.syncYieldSafe===true&&summary.errors.length===0&&!summary.coordinationPending;
  return summary;
}

export const main = runBriefing;

// 直接執行時才跑（被 import 時不跑）
if (import.meta.url === `file://${process.argv[1]}`) {
  process.env.PHASE4_EXECUTION_PHASE ??= 'SYNC';
  import('../scripts/phase4-run.js')
    .catch((err) => {
      log.error('fatal', { error: describeError(err) });
      process.exit(1);
    });
}
