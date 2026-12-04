import {morningCoachFooter} from './morningCoachFooter.js';
/**
 * 每日簡報流程。
 *
 * 效率原則：
 *  - 每 15 分鐘的 polling 只抓「判斷起床所需的最新 Sleep / Recovery」。
 *  - 只有真的準備發報告了，才抓 45 天歷史算 baseline。
 */

import {currentDurableExecution} from './phase4ExecutionContext.js';
import { BASELINE, REPORT_CLAIM, WAKE } from './config.js';
import { LATE_POLICY } from './briefingState.js';
import { requireUserId } from './userContext.js';
import { t, formatLocalDate } from './localization.js';
import { localDate } from './time.js';
import { BRIEFING_OUTCOME, isRetryableOutcome } from './briefingState.js';
import {
  buildObservations, completedCycles, detectWake, baselineRecords, stageFor,
  computeBaselines, evaluateAll, detectTrends, yesterdayCycleFor, shortSleepPending,
} from './analyze.js';
import { renderDaily } from './format.js';
import { displayNameFor } from './displayName.js';
import { buildNarrative } from './narrative.js';
import {morningInsights} from './morningSources.js';
import { requireLifecycle,ACCOUNT_INACTIVE } from './accountLifecycle.js';
import { log, describeError } from './logger.js';
import { DELIVERY_RESULT, deliverReport, renewReportClaim } from './reportDelivery.js';

/**
 * @param {string} userId   **必填**。這份報告屬於誰。
 * @param {string} timezone **該使用者的**時區（不是全域 TIMEZONE）。
 * @param {object} telegram 已經綁定到該使用者 chat 的 telegram client。
 */
export async function runDaily({
  db, userId, source, coach, telegram,bodyEnergy,keys, timezone, locale = 'zh-TW', now = new Date(),presentationClock,morningSnapshot,prepareMorningSources,
  // ★ R3：這一輪的帳號啟用世代（由 index.js 的 worker 進入點捕捉）是**必填**的。
  // 報告是使用者健康路徑：認領、遞送授權、送出都要帶著它。少傳就大聲失敗；
  // 測試／管理用途必須明確寫 LIFECYCLE_UNFENCED。
  expectedLifecycleGeneration,
}) {
  if (typeof coach?.bindSnapshot === 'function') coach = await coach.bindSnapshot();
  const uid = requireUserId(userId, 'runDaily');
  requireLifecycle(expectedLifecycleGeneration, 'runDaily');
  // 1) 輕量 polling。刻意放在去重之前：health_date 是從最新那筆睡眠算出來的，
  //    沒抓資料就不知道要用哪個 key 去重。「完全沒事做」的快速返回在 index.js。
  const { sleeps: pollSleeps, recoveries: pollRecoveries } = await source.poll();
  const liveNow=()=>new Date(currentDurableExecution()?.presentationClock?.()??presentationClock?.()??now);
  now=liveNow();
  let wake = detectWake({
    observations: buildObservations({
      sleeps: pollSleeps, recoveries: pollRecoveries, timezone,
    }),
    now,
    timezone,
  });

  // 每一次評估都留下足夠的欄位，讓事後可以區分「跑了但還不能發」與「根本
  // 沒跑」。2026-09-12 的事故裡這兩者在紀錄上長得一模一樣，追查時只能靠
  // cron heartbeat 反推。
  //
  // ⚠️ 這些只是 log。真正的耐久狀態需要一張新表（見 README / v8 提案）——
  // 沒有經過核可之前不會寫任何新的 production 狀態。
  let evaluatedAt = new Date(now).toISOString();
  let todayLocal = localDate(now, timezone);
  let observationAgeMinutes = wake.record?.endUtc
    ? Math.round((new Date(now).getTime() - Date.parse(wake.record.endUtc)) / 60_000)
    : null;
  /** 這個 reason 會不會因為「等一下再跑一次」而改變？ */
  const retryable = wake.reason !== 'sleep_too_old';
  const base = {
    evaluated_at: evaluatedAt,
    local_date: todayLocal,
    timezone,
    observation_health_date: wake.healthDate ?? wake.record?.healthDate ?? null,
    observation_age_minutes: observationAgeMinutes,
  };

  /**
   * 把「這一輪看到什麼」寫成耐久狀態（v8）。
   *
   * 絕不讓它失敗影響簡報本身：診斷是附加價值，不是先決條件。
   */
  const recordEvaluation = async (outcome, extra = {}) => {
    if (typeof db.recordBriefingEvaluation !== 'function') return;
    try {
      await db.recordBriefingEvaluation({
        userId: uid,
        reportType: 'daily',
        evaluatedAt,
        localDate: todayLocal,
        targetHealthDate: wake.healthDate ?? wake.record?.healthDate ?? null,
        outcome,
        retryable: isRetryableOutcome(outcome),
        observationAgeMinutes,
        ...extra,
      });
    } catch (err) {
      log.warn('briefing_evaluation_record_failed', { error: describeError(err) });
    }
  };

  /** detectWake 的 reason → 耐久詞彙。分得細才答得出「我在等什麼」。 */
  const OUTCOME_FOR_REASON = {
    no_main_sleep: BRIEFING_OUTCOME.WAITING_FOR_SLEEP,
    sleep_not_scored: BRIEFING_OUTCOME.WAITING_FOR_SLEEP_SCORE,
    recovery_missing: BRIEFING_OUTCOME.WAITING_FOR_RECOVERY,
    recovery_not_scored: BRIEFING_OUTCOME.WAITING_FOR_RECOVERY_SCORE,
    too_soon: BRIEFING_OUTCOME.TOO_SOON,
  };

  const markMissed=async()=>{
    const missedHealthDate = wake.healthDate ?? wake.record?.healthDate ?? null;
    log.warn('daily_discarded_window_expired', {
      ...base,
      late_window_hours: LATE_POLICY.LATE_WINDOW_HOURS,
      hours_since_wake: wake.hoursSinceWake ?? null,
      terminal: true,
    });
    // 已經送出過的那一天不算漏發 —— 那只是一筆過期的舊觀測。
    const alreadyDelivered = missedHealthDate
      ? await db.isSent(uid, 'daily', missedHealthDate).catch(() => false)
      : false;
    if (alreadyDelivered) {
      const staleObservation = missedHealthDate !== todayLocal;
      await recordEvaluation(BRIEFING_OUTCOME.ALREADY_SENT, {
        reason: staleObservation ? 'prior_health_date' : 'current_health_date',
      });
      return {
        status: 'already_sent', healthDate: missedHealthDate,
        localDate: missedHealthDate, staleObservation,
      };
    }
    // ★ 冪等靠**耐久狀態**，不靠通知冷卻。
    // 排程每 10 分鐘跑一次，如果每一輪都重新宣告一次漏發，那就是把一個
    // 修好的問題換成另一個騷擾來源。已經記成 MISSED 的同一天就直接收工。
    let alreadyMissed = false;
    if (missedHealthDate && typeof db.getBriefingEvaluation === 'function') {
      try {
        const prev = await db.getBriefingEvaluation(uid, 'daily');
        alreadyMissed = prev?.outcome === BRIEFING_OUTCOME.MISSED
          && prev?.targetHealthDate === missedHealthDate;
      } catch { alreadyMissed = false; }
    }
    if (!alreadyDelivered && !alreadyMissed) {
      await recordEvaluation(BRIEFING_OUTCOME.MISSED, {
        reason: wake.reason,
        detail: `age_hours=${wake.hoursSinceWake ?? '?'}`,
      });
      // 只通知一次：用 health_date 當訊號名稱，所以同一天不會重複，
      // 不同天各自可以通知。冷卻取很長，避免任何重播。
      if (missedHealthDate) {
        await telegram.notifyError(
          `daily_missed_${missedHealthDate}`,
          t(locale, 'error.dailyMissed', { date: formatLocalDate(missedHealthDate, locale) }),
          { cooldownHours: 24 * 30 },
        ).catch(() => false);
      }
    }
    return {
      status: 'missed', reason: wake.reason, retryable: false, healthDate: missedHealthDate,
    };
  };
  if (!wake.ready) {
    log.info('daily_not_ready', {
      ...base,
      reason: wake.reason,
      minutes_since_wake: wake.minutesSinceWake ?? null,
      hours_since_wake: wake.hoursSinceWake ?? null,
      health_date: wake.healthDate ?? null,
      retryable,
    });
    // ★ 超過補發時限是**終局**：再跑一百次也不會變。
    if(wake.reason==='sleep_too_old')return markMissed();
    await recordEvaluation(
      OUTCOME_FOR_REASON[wake.reason] ?? BRIEFING_OUTCOME.WAITING_FOR_SLEEP,
      { reason: wake.reason },
    );
    return { status: 'not_ready', reason: wake.reason, retryable };
  }

  let healthDate = wake.healthDate;

  // 2) 去重：用 health_date，不是執行當天。所以下午才起床、或跨午夜才跑到，
  //    都還是同一個 key，不會漏發也不會重複發。
  if (await db.isSent(uid, 'daily', healthDate)) {
    // ★ 區分兩種 already_sent：
    //   · 今天的份已經送了 → 使用者沒在等任何東西
    //   · **前一天**的份已經送了，而今天的資料還沒出現 → 使用者正在等，
    //     而系統看起來卻像「沒事做」。2026-09-12 事故走的正是這一條。
    const staleObservation = healthDate !== todayLocal;
    log.info('daily_already_sent', {
      ...base,
      health_date: healthDate,
      stale_observation: staleObservation,
      awaiting_current_date: staleObservation,
    });
    await recordEvaluation(BRIEFING_OUTCOME.ALREADY_SENT, {
      reason: staleObservation ? 'prior_health_date' : 'current_health_date',
    });
    return {
      status: 'already_sent', healthDate, localDate: healthDate, staleObservation,
    };
  }

  // Fetch the same history used by the report exactly once. Re-select the
  // newest main sleep before claiming, including WHOOP corrections/new segments.
  const prepared=prepareMorningSources?await prepareMorningSources():undefined;
  if(prepared===null){
    await recordEvaluation(BRIEFING_OUTCOME.READY,{reason:'MORNING_SYNC_PENDING'});
    return {status:'not_ready',reason:'MORNING_SYNC_PENDING',retryable:true};
  }
  if(prepared?.coach)coach=prepared.coach;
  const history=prepared?.history??await source.history();
  const historyObservations=buildObservations({...history,timezone});
  wake=detectWake({observations:historyObservations,now:liveNow(),timezone});
  if(!wake.ready){
    if(wake.reason==='sleep_too_old')return markMissed();
    await recordEvaluation(OUTCOME_FOR_REASON[wake.reason]??BRIEFING_OUTCOME.WAITING_FOR_SLEEP,{reason:wake.reason});
    return {status:'not_ready',reason:wake.reason,retryable:true};
  }
  healthDate=wake.healthDate;
  if(await db.isSent(uid,'daily',healthDate))return {status:'already_sent',healthDate,localDate:healthDate};
  const preparedBriefing=buildBriefing({...history,timezone,healthDate,wakeSleepId:wake.record.sleepId});
  if(shortSleepPending({wake,baselines:preparedBriefing.baselines,now:liveNow(),timezone})){
    await recordEvaluation(BRIEFING_OUTCOME.TOO_SOON,{reason:'SHORT_SLEEP_WAIT'});
    return {status:'not_ready',reason:'SHORT_SLEEP_WAIT',retryable:true};
  }

  // Optional qualified Body ordering, before any report claim or model work.
  // The original full SYNC and separately admitted DRAIN remain downstream;
  // a bounded wait never records a send or changes this health-day dedupe key.
  if(typeof bodyEnergy?.beforeMorning==='function'){
    const readiness=await bodyEnergy.beforeMorning({userId:uid,healthDate,wakeSleepId:wake.record.sleepId,
      pollSleeps,pollRecoveries,expectedLifecycleGeneration});
    if(readiness?.action==='DEFER'){
      await recordEvaluation(BRIEFING_OUTCOME.READY,{reason:'BODY_SOURCE_ONE_CADENCE_WAIT'});
      return {status:'DAILY_DEFERRED_BODY',healthDate,localDate:healthDate,retryable:true};
    }
  }

  log.info('daily_wake_detected', {
    health_date: healthDate,
    sleep_id: wake.record.sleepId,
    minutes_since_wake: wake.minutesSinceWake,
  });

  // 3) 取得發送權（跨 process）。isSent 到寫入 SENT 之間有 TOCTOU 空窗，
  //    claim 把那段空窗鎖起來：同一份報告同時只有一個 process 會做事。
  //    刻意放在「抓歷史 / 呼叫 LLM」之前 —— 沒搶到就不必浪費那些成本。
  const claiming = typeof db.claimReport === 'function';
  // claim / dedupe 的邏輯 key 一律含 userId：Alice 的 claim 不可阻塞 Bob
  const claimKey = { userId: uid, ...{ reportType: 'daily', localDateKey: healthDate } };
  async function ambiguousResult({ observed = false, error, sleepId, cycleId } = {}) {
    const result = {status: 'delivery_ambiguous', healthDate, localDate: healthDate, retryable: false};
    if (error) result.error = error;
    try {
      result.newAmbiguity = await db.recordRun({
        ...claimKey, healthDate, status: 'AMBIGUOUS', sleepId, cycleId, detail: error,
      }, {observeAmbiguousAt: observed ? liveNow().toISOString() : null});
    } catch (err) {
      // Failure to persist is operationally unsafe. Let the next observation
      // retry this marker, without reopening the send or recording a false repeat.
      log.error('daily_ambiguity_record_failed', { health_date: healthDate, error: describeError(err) });
      return result;
    }
    // An unconfirmed in-flight delivery remains unsafe for this tick, but
    // only the observer that wrote the first marker records a new failure.
    if (result.newAmbiguity === true) {
      await recordEvaluation(BRIEFING_OUTCOME.FAILED, { reason: 'delivery_ambiguous' });
      log.error('daily_delivery_ambiguous', { health_date: healthDate });
    }
    return result;
  }
  let claim = { granted: true, owner: null };
  if (claiming) {
    claim = await db.claimReport({
      ...claimKey, ttlMs: REPORT_CLAIM.TTL_MS,
      ...(presentationClock?{now:liveNow()}:{}),
      // ★ R2：認領屬於這一輪的啟用期（見 db.claimReport）。
      expectedLifecycleGeneration,
    });
    if (!claim.granted) {
      // ★ 三種拒絕要分開，因為處置完全不同：
      //   already_sent  使用者已經收到了 → 什麼都不用做
      //   ambiguous     上一次送出結果不明 → **終局**，排程永遠不再自動送。
      //                 這是 fail-closed：寧可漏一次，也不要讓人收到兩份。
      //   claim_busy    別人正在做 → 下一輪再看
      if (claim.ambiguous) {
        return ambiguousResult({observed: true});
      }
      log.info('daily_claim_denied', {
        health_date: healthDate, already_sent: claim.alreadySent,
      });
      await recordEvaluation(
        claim.alreadySent ? BRIEFING_OUTCOME.ALREADY_SENT : BRIEFING_OUTCOME.CLAIM_BUSY,
      );
      return {
        status: claim.alreadySent ? 'already_sent' : 'claim_busy',
        healthDate,
        localDate: healthDate,
      };
    }
  }

  /** 還沒送出就失敗時把發送權還回去，讓下一輪立刻重試（不必等 TTL）。 */
  const releaseClaim = async () => {
    if (!claiming || !claim.owner) return;
    try {
      await db.releaseClaim({ ...claimKey, owner: claim.owner });
    } catch (err) {
      log.warn('daily_claim_release_failed', { error: describeError(err) });
    }
  };

  // 4) 準備發報告了 → 才抓 45 天歷史
  let briefing;
  let coachText;
  let narrativeSource = null;
  let narrativeFailure = null;
  let text,bodyEnergySection,ordinaryText;
  try {
    briefing = preparedBriefing;
    // Statistics use the exact canonical history used by the data section.
    let insights=null;
    try{insights=morningInsights(history,timezone,healthDate);}catch{/* Optional statistics cannot block the report. */}
    briefing.whatChanged = insights?.whatChanged ?? null;
    briefing.historyDays = insights?.historyDays ?? null;

    // ★ 敘述層（H-05）。健康判斷與**每一個字**都由應用程式擁有：
    // 模型收到的是一份已經寫好的句子清單，它唯一能回的是一串 id。
    // 它挑得不合法（編造 id、丟掉事實骨幹…）就用預設順序，
    // 使用者一樣拿得到一段完整可讀的話。見 narrativePlan.js。
    const narrative = await buildNarrative({
      briefing,
      locale,
      plan: typeof coach?.narrativePlan === 'function'
        ? (fragments) => coach.narrativePlan(fragments, { period: 'daily' })
        : null,
    });
    coachText = narrative.text;
    narrativeSource = narrative.source;
    narrativeFailure = narrative.failureCategory;

    await coach?.assertSnapshot?.();
    text = renderDaily(briefing, coachText, { displayName: await displayNameFor(db, uid), locale });
    ordinaryText=text;
    if(bodyEnergy){
      try{bodyEnergySection=await bodyEnergy.currentSection({userId:uid,healthDate,requestedAt:liveNow(),morning:true,expectedSleepId:briefing.sleepId});
        if(bodyEnergySection&&bodyEnergySection.status!=='QUALIFICATION_PENDING')text+='\n\n'+bodyEnergySection.message;
        else bodyEnergySection=null;
      }catch{bodyEnergySection=null;}
    }
    text+=await morningCoachFooter({text,briefing,locale,coach,db,userId:uid,keys});
    // ★ 補發必須看得出來是補發。標示用的是**這份報告的 health_date**，
    // 不是執行當下的日期 —— 使用者要知道這是哪一天的報告。

  } catch (err) {
    await releaseClaim();
    throw err;
  }

  // 5) ★ 生成結束、外部送出開始。
  //
  //    先續租一次：抓 45 天歷史 + 等模型回應可能已經吃掉大半個租期，
  //    而正常的長工作不該因此失去所有權。續租只是效率 ——
  //    真正的安全邊界是下面 deliverReport() 裡的授權圍欄。
  await renewReportClaim({
    db, claimKey, claim, ttlMs: REPORT_CLAIM.RENEW_MS, now:liveNow(), stage: 'pre_send',
  });

  // Provider windows stay fixed; eligibility and late policy use the live
  // presentation clock after generation and lease renewal.
  now=liveNow();
  wake=detectWake({observations:historyObservations,now,timezone});
  evaluatedAt=now.toISOString();todayLocal=localDate(now,timezone);
  observationAgeMinutes=wake.record?.endUtc?Math.round((now.getTime()-Date.parse(wake.record.endUtc))/60000):null;
  Object.assign(base,{evaluated_at:evaluatedAt,local_date:todayLocal,observation_age_minutes:observationAgeMinutes});
  if(!wake.ready){
    await releaseClaim();
    if(wake.reason==='sleep_too_old')return markMissed();
    await recordEvaluation(OUTCOME_FOR_REASON[wake.reason]??BRIEFING_OUTCOME.WAITING_FOR_SLEEP,{reason:wake.reason});
    return {status:'not_ready',reason:wake.reason,retryable:wake.reason!=='sleep_too_old'};
  }
  if(wake.late){const prefix=t(locale,'daily.late',{date:formatLocalDate(healthDate,locale)});text=prefix+text;ordinaryText=prefix+ordinaryText;}
  const dailySender=bodyEnergySection?{send:async(content,options)=>{
    let bodyOnlyFenced=false;
    const sent=await telegram.send(content,{...options,authorize:async()=>{
      // This is the transport's last awaited authority, immediately before
      // fetch. An ordinary snapshot rejection never becomes a Body fallback.
      if(options?.authorize&&await options.authorize()===false)return false;
      try{await bodyEnergySection.verifyCurrent();return true;}catch{bodyOnlyFenced=true;return false;}
    }});
    // The send contract guarantees authorize=false performs zero transport.
    // Only that exact suppression can reuse this claim for ordinary text;
    // no delivery, network error or uncertain acknowledgment is retried.
    if(bodyOnlyFenced&&sent?.suppressed===ACCOUNT_INACTIVE&&sent?.messageId===null)
      return telegram.send(ordinaryText,options);
    return sent;
  }}:telegram;

  // Persist only this claim's original values; no prior or uncertain report is replayed.
  if(morningSnapshot&&claim.owner)await morningSnapshot.capture({userId:uid,healthDate,claim,briefing});
  const delivery = await deliverReport({
    db, claimKey, claim, telegram:dailySender, text, now: liveNow,
    authorizeContent:typeof coach?.assertSnapshot==='function'?()=>coach.assertSnapshot():undefined,
  });

  if (delivery.result === DELIVERY_RESULT.DRY_RUN) return {status:'dry_run',healthDate,localDate:healthDate};

  if (delivery.result === DELIVERY_RESULT.FENCED) {
    // 租約在生成期間過期，別人接手了（而且可能已經送出）。
    // **不送、不還 claim、不寫 FAILED** —— 這一輪什麼都沒發生。
    log.warn('daily_delivery_fenced', { ...base, health_date: healthDate });
    await recordEvaluation(BRIEFING_OUTCOME.CLAIM_BUSY, { reason: 'ownership_lost' });
    return { status: 'claim_lost', healthDate, localDate: healthDate };
  }

  if (delivery.result === DELIVERY_RESULT.SUPPRESSED_STALE_LIFECYCLE) {
    // ★ R3 / R2-REPORT-01：帳號在分析與送出之間被停用（或停用再啟用）。
    //
    // **什麼都沒送出去**，所以絕不可以掉進下面的 SENT 分支：寫下 SENT 會讓
    // 這一天的晨報被當成已經送過，使用者在合法重新啟用之後就永遠收不到了。
    // 不寫 SENT、不寫 FAILED（那不是故障）、不動任何送達成功的標記；
    // 認領已經在 deliverReport 裡歸還，新的啟用期可以重新認領並真的送出。
    log.info('daily_delivery_suppressed_lifecycle', { ...base, health_date: healthDate });
    await recordEvaluation(BRIEFING_OUTCOME.CLAIM_BUSY, { reason: 'lifecycle_changed' });
    return { status: 'suppressed_stale_lifecycle', healthDate, localDate: healthDate };
  }

  if (delivery.result === DELIVERY_RESULT.DEFINITE_FAILURE) {
    // 證明得了沒送出去 → 發送權已經歸還，下一輪可以安全重試。
    await db.recordRun({
      userId: uid,
      reportType: 'daily',
      localDateKey: healthDate,
      healthDate,
      sleepId: briefing.sleepId,
      cycleId: briefing.cycleId,
      status: 'FAILED',
      detail: delivery.error,
    }, { throwOnError: false });
    await recordEvaluation(BRIEFING_OUTCOME.FAILED, { reason: 'telegram_send_failed' });
    log.error('daily_telegram_failed', { health_date: healthDate, error: delivery.error });
    return {
      status: 'telegram_failed', healthDate, localDate: healthDate, error: delivery.error,
    };
  }

  if (delivery.result === DELIVERY_RESULT.AMBIGUOUS) {
    // ★ 這就是 H-01。Telegram 可能已經把晨報交給使用者了，只是我們證明不了。
    // claim 已經是終局狀態，排程**不會**再送一次。
    return ambiguousResult({error: delivery.error, sleepId: briefing.sleepId, cycleId: briefing.cycleId});
  }

  const sent = { messageId: delivery.messageId };

  // 6) 記錄。訊息已經發出去、收不回來了 —— 紀錄寫入失敗不能當成「發送失敗」。
  //
  //    ★ 這裡**不再**是防重發的最後一道防線。claim 的 delivery_state 已經是
  //    DELIVERED（終局），所以就算這筆 SENT 寫失敗，下一輪也拿不到發送權。
  //    仍然要大聲喊：缺紀錄會讓事後追查與統計失真。
  let recorded = true;
  try {
    await db.recordRun({
      userId: uid,
      reportType: 'daily',
      localDateKey: healthDate,
      healthDate,
      sleepId: briefing.sleepId,
      cycleId: briefing.cycleId,
      telegramMessageId: sent.messageId,
      status: 'SENT',
      detail: narrativeFailure ? `narrative=${narrativeSource};reason=${narrativeFailure}` : null,
    });
  } catch (err) {
    recorded = false;
    log.error('daily_record_failed_after_send', {
      health_date: healthDate, error: describeError(err),
    });
    await telegram.notifyError(
      'daily_record',
      t(locale, 'error.dailyRecord'),
    );
  }

  await recordEvaluation(
    wake.late ? BRIEFING_OUTCOME.SENT_LATE : BRIEFING_OUTCOME.SENT,
    { reason: wake.late ? 'late_delivery' : null },
  );

  log.info('daily_sent', {
    health_date: healthDate, stage: briefing.stage, samples: briefing.sampleCount,
    late: Boolean(wake.late),
    narrative_source: narrativeSource, narrative_failure: narrativeFailure,
    chars: text.length, recorded,
  });
  return {
    status: 'sent', healthDate, localDate: healthDate, text, briefing,
    late: Boolean(wake.late), coachUsed: narrativeSource === 'model',
    narrativeSource, narrativeFailure, recorded,
  };
}

/**
 * 純函式：原始資料 → 算好的 briefing 物件（好測、dry-run 也用它）。
 *
 * healthDate 是「要報告哪一個健康日」。一律用它做顯示日期、baseline 排除與趨勢
 * 起點，執行當下的日期完全不參與。
 */
export function buildBriefing({
  sleeps, recoveries, cycles, timezone, healthDate = null, wakeSleepId,
}) {
  // 每個 health_date 一筆（同日多筆主睡眠取 sleep.end 最晚那筆）
  const observations = buildObservations({ sleeps, recoveries, timezone });

  const todayRecord = (healthDate
      ? observations.find((o) => o.healthDate === healthDate)
      : null)
    ?? observations.find((o) => o.sleepId === String(wakeSleepId))
    ?? observations[0];
  if (!todayRecord) throw new Error('buildBriefing：找不到任何主睡眠紀錄');

  const reportDate = healthDate ?? todayRecord.healthDate;

  // 昨日 Strain：sleep.end 之前最近一個已完成 cycle（單向，不會拿到起床後的）
  const cyclesDesc = completedCycles(cycles);
  const yesterdayCycle = yesterdayCycleFor(todayRecord, cyclesDesc);

  const baseSet = baselineRecords({
    records: observations,
    healthDate: reportDate,
    excludeSleepId: todayRecord.sleepId,
  });
  const sampleCount = Math.min(baseSet.length, BASELINE.TARGET_SAMPLES);
  const stage = stageFor(baseSet.length);

  // strain 的基準也走 yesterdayCycleFor，跟今日顯示值同一個口徑
  const baselines = computeBaselines({ records: baseSet, cycles: cyclesDesc });

  const metrics = evaluateAll({ record: todayRecord, cycle: yesterdayCycle, baselines, stage });

  // 趨勢：從本次報告的 health_date 往回取逐日相鄰的健康日，缺一天就中斷
  const trends = detectTrends({
    observations,
    baselines,
    stage,
    anchorDate: reportDate,
  });

  return {
    kind: 'daily',
    healthDate: reportDate,
    localDate: reportDate, // 舊欄位名，值與 healthDate 相同
    sleepId: todayRecord.sleepId,
    cycleId: yesterdayCycle ? String(yesterdayCycle.id) : null,
    stage,
    sampleCount,
    baselineTotalRecords: baseSet.length,
    metrics,
    baselines,
    trends,
  };
}
