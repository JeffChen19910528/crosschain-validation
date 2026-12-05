/**
 * occExecutor.js — OCC 批次管線
 *
 *  submit() ─► 待驗證佇列 ─► 規則偵測 O(n) ─► 來源鏈 validateBatch ─► 放款佇列 ─► 目標鏈 releaseBatch
 *                                  └─ 模糊案例 ─► AI（獨立通道，不阻塞其他交易）─┘
 *
 * 保證：
 *  - 批次視窗自第一筆起算、不會被後續交易重置，滿 maxBatch 立即處理（不會飢餓）
 *  - 同一時間只有一個驗證迴圈、每條目標鏈一個放款迴圈
 *  - 只有鏈上回報 OrderExecuted 的交易才會放款
 *  - 失敗以退避重試；合約批次函數可安全重送
 */
const fs   = require("fs");
const path = require("path");
const { detectConflicts } = require("./conflictDetector");

const AI_LOG = path.join(__dirname, "../logs/ai-decisions.jsonl");

function writeAiLog(entry) {
  try {
    fs.mkdirSync(path.dirname(AI_LOG), { recursive: true });
    fs.appendFileSync(AI_LOG, JSON.stringify(entry) + "\n");
  } catch (err) {
    console.error("[OCC] cannot write AI log:", err.message);
  }
}

/** FIFO 佇列：以 Map 保存插入順序並去重，入列 / 取出每筆 O(1) */
class Pump {
  constructor({ windowMs, maxBatch, retryMs, handler }) {
    Object.assign(this, { windowMs, maxBatch, retryMs, handler });
    this.queue = new Map();
    this.timer = null;
    this.running = false;
    this.failures = 0;
  }

  push(item) {
    if (!this.queue.has(item.requestId)) this.queue.set(item.requestId, item);
    this.schedule();
  }

  schedule(delay) {
    if (this.running || !this.queue.size) return;
    const full = this.queue.size >= this.maxBatch && delay === undefined && !this.backingOff;
    if (this.timer && !full) return; // 不重置既有計時器
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), full ? 0 : (delay ?? this.windowMs));
  }

  take() {
    // 連續失敗後逐筆處理，隔離造成批次 revert 的項目
    const limit = this.failures >= 2 ? 1 : this.maxBatch;
    const batch = [];
    for (const [id, item] of this.queue) {
      this.queue.delete(id);
      batch.push(item);
      if (batch.length >= limit) break;
    }
    return batch;
  }

  async run() {
    this.timer = null;
    this.backingOff = false;
    this.running = true;
    const batch = this.take();
    let retry = [];
    try {
      retry = (await this.handler(batch)) || [];
      this.failures = 0;
    } catch (err) {
      console.error("[OCC] batch failed, will retry:", err.message);
      retry = batch;
      this.failures++;
    }
    // 重試項目排到佇列尾端，避免單一壞項目擋住後面的交易
    for (const item of retry) this.queue.set(item.requestId, item);
    this.running = false;
    if (retry.length) {
      this.backingOff = true;
      clearTimeout(this.timer);
      this.timer = null;
      this.schedule(Math.min(this.retryMs * 2 ** Math.min(this.failures, 6), 30000));
    } else {
      this.schedule(0);
    }
  }

  get idle() { return !this.running && !this.queue.size; }
  stop() { clearTimeout(this.timer); this.timer = null; this.queue.clear(); }
}

class OccExecutor {
  /**
   * @param {object} opts
   * @param {object} opts.chains  以邏輯 chainId 為 key 的 adapter：
   *   { validateBatch(decisions) -> committedIds[], releaseBatch(transfers) -> deferredIds[], availableLiquidity() -> bigint }
   * @param {Function} [opts.askAi]  (candidates, context) -> Map<requestId, note>
   */
  constructor({
    chains, askAi = null,
    aiMode = "ambiguous", aiFailPolicy = "abort",
    batchWindowMs = 50, maxBatch = 100, retryMs = 500, aiChunk = 50,
    log = () => {}, aiLog = writeAiLog, onDone = () => {},
  }) {
    if (!["ambiguous", "always", "off"].includes(aiMode)) throw new Error(`Invalid AI_MODE: ${aiMode}`);
    if (!["abort", "commit"].includes(aiFailPolicy)) throw new Error(`Invalid AI_FAIL_POLICY: ${aiFailPolicy}`);
    Object.assign(this, { chains, askAi, aiMode, aiFailPolicy, log, aiLog, onDone });
    this.inFlight = new Set();
    this.releases = new Map(Object.keys(chains).map(id => [id, new Pump({
      windowMs: 0, maxBatch, retryMs, handler: batch => this.release(id, batch),
    })]));
    this.validation = new Pump({ windowMs: batchWindowMs, maxBatch, retryMs, handler: batch => this.validate(batch) });
    this.ai = new Pump({ windowMs: 0, maxBatch: aiChunk, retryMs, handler: batch => this.review(batch) });
  }

  submit(tx) {
    if (this.inFlight.has(tx.requestId)) return;
    this.inFlight.add(tx.requestId);
    this.validation.push(tx);
  }

  submitRelease(tx) {
    this.releases.get(String(tx.targetChainId)).push(tx);
  }

  async validate(batch) {
    batch.sort((a, b) => String(a.srcChainId).localeCompare(String(b.srcChainId)) || Number(BigInt(a.seqNo) - BigInt(b.seqNo)));
    const { conflicts, ambiguous } = detectConflicts(batch.filter(t => !t.decision));
    const useAi = this.askAi && this.aiMode !== "off";

    const bySource = new Map();
    for (let tx of batch) {
      if (!tx.decision) { // 已有 decision 者代表 AI 已判定或重試
        if (conflicts.has(tx.requestId)) {
          tx = { ...tx, decision: { hasConflict: true, note: conflicts.get(tx.requestId) } };
        } else if (useAi && (this.aiMode === "always" || ambiguous.has(tx.requestId))) {
          this.ai.push({ ...tx, ambiguous: ambiguous.has(tx.requestId), context: batch });
          continue;
        } else {
          tx = { ...tx, decision: { hasConflict: false, note: "no conflict" } };
        }
      }
      const key = String(tx.srcChainId);
      if (!bySource.has(key)) bySource.set(key, []);
      bySource.get(key).push(tx);
    }

    // 兩條來源鏈互相獨立，平行結算
    const retry = [];
    await Promise.all([...bySource].map(async ([src, txs]) => {
      try {
        await this.settle(src, txs);
      } catch (err) {
        console.error(`[OCC] settlement on chain ${src} failed:`, err.message);
        retry.push(...txs);
      }
    }));
    if (retry.length && retry.length === batch.length) throw new Error("validation failed for whole batch");
    return retry;
  }

  async settle(srcChainId, txs) {
    const checked = await this.checkLiquidity(txs);
    const committed = new Set(await this.chains[srcChainId].validateBatch(
      checked.map(t => ({ requestId: t.requestId, hasConflict: t.decision.hasConflict, note: t.decision.note }))
    ));
    for (const tx of checked) {
      this.inFlight.delete(tx.requestId);
      if (committed.has(tx.requestId)) this.submitRelease(tx);
      else this.onDone(tx);
    }
    this.log(`[OCC] chain ${srcChainId}: ${committed.size} committed, ${checked.length - committed.size} aborted`);
  }

  /** 目標鏈流動性不足的交易改為 abort 退款，避免來源鏈已結算卻無法放款 */
  async checkLiquidity(txs) {
    const remaining = new Map();
    const checked = [];
    for (const tx of txs) {
      if (tx.decision.hasConflict) { checked.push(tx); continue; }
      const dst = String(tx.targetChainId);
      if (!remaining.has(dst)) {
        let available = await this.chains[dst].availableLiquidity();
        for (const queued of this.releases.get(dst).queue.values()) available -= BigInt(queued.amount);
        remaining.set(dst, available);
      }
      const left = remaining.get(dst) - BigInt(tx.amount);
      if (left < 0n) {
        checked.push({ ...tx, decision: { hasConflict: true, note: "Insufficient destination liquidity" } });
      } else {
        remaining.set(dst, left);
        checked.push(tx);
      }
    }
    return checked;
  }

  async review(batch) {
    const started = Date.now();
    this.aiLog({ type: "batch_start", time: started, size: batch.length, seqNos: batch.map(t => Number(t.seqNo)) });
    let aborts = null;
    try {
      const context = [...new Map(batch.flatMap(t => t.context).map(t => [t.requestId, t])).values()];
      aborts = await this.askAi(batch, context);
      const byId = new Map(batch.map(t => [t.requestId, t]));
      this.aiLog({
        type: "ai_result", time: Date.now(), elapsed_ms: Date.now() - started, batch_size: batch.length,
        commits: batch.length - aborts.size, aborts: aborts.size,
        abort_details: [...aborts].map(([id, note]) => ({ seqNo: String(byId.get(id)?.seqNo), note })),
      });
    } catch (err) {
      console.error("[OCC] AI Agent error:", err.message);
      this.aiLog({
        type: "ai_error", time: Date.now(), elapsed_ms: Date.now() - started, batch_size: batch.length,
        error: err.message.slice(0, 200), policy: this.aiFailPolicy,
      });
    }
    for (const { context, ambiguous, ...tx } of batch) {
      let decision;
      if (aborts) {
        decision = aborts.has(tx.requestId)
          ? { hasConflict: true, note: aborts.get(tx.requestId) }
          : { hasConflict: false, note: "no conflict (AI reviewed)" };
      } else if (ambiguous && this.aiFailPolicy === "abort") {
        decision = { hasConflict: true, note: "AI unavailable: ambiguous order refunded" };
      } else {
        decision = { hasConflict: false, note: "no rule conflict (AI unavailable)" };
      }
      this.validation.push({ ...tx, decision });
    }
  }

  async release(dstChainId, batch) {
    const deferred = new Set(await this.chains[dstChainId].releaseBatch(
      batch.map(t => ({ requestId: t.requestId, recipient: t.recipient, amount: t.amount, srcChainId: t.srcChainId }))
    ));
    this.log(`[OCC] chain ${dstChainId}: released ${batch.length - deferred.size}, deferred ${deferred.size}`);
    for (const tx of batch) if (!deferred.has(tx.requestId)) this.onDone(tx);
    return batch.filter(t => deferred.has(t.requestId));
  }

  get idle() {
    return this.validation.idle && this.ai.idle && [...this.releases.values()].every(p => p.idle);
  }

  stop() {
    [this.validation, this.ai, ...this.releases.values()].forEach(p => p.stop());
  }
}

module.exports = OccExecutor;
