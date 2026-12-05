/**
 * oracle.js — AO4C Oracle 中繼層
 *
 *  1. 啟動時由檢查點之後的鏈上事件回補：尚未結算的交易重新驗證、已結算未放款的交易重新放款
 *  2. 以區塊游標輪詢兩條鏈的 OrderRevealed（不遺漏事件）
 *  3. 交給 OccExecutor 批次驗證與放款
 *
 * 環境變數：AI_MODE=ambiguous|always|off、AI_FAIL_POLICY=abort|commit、
 *          BATCH_WINDOW_MS、MAX_BATCH、ORACLE_ACCOUNT_INDEX
 */
require("dotenv").config({ path: __dirname + "/.env" });
const OccExecutor = require("./occExecutor");
const { askClaudeConflict } = require("./aiConflictAgent");
const path = require("path");
const { CHAINS, ROOT, otherLabel } = require("../lib/chains");
const { loadCheckpoint, saveCheckpoint } = require("../lib/checkpoint");
const { loadContract } = require("../lib/contractArtifact");
const { createProvider, sendCall, parseLogs, watchEvents, readAllEvents } = require("../lib/rpc");

const ACCOUNT_INDEX = Number(process.env.ORACLE_ACCOUNT_INDEX || 0);
const CHECKPOINT = path.join(ROOT, "logs/oracle-checkpoint.json");

async function connect(label) {
  const cfg = CHAINS[label];
  const provider = createProvider(cfg.rpcUrl);
  const { contract, address } = loadContract(provider, cfg.buildPath);
  const account = (await provider.send("eth_accounts", []))[ACCOUNT_INDEX];

  // 同一條鏈的交易依序送出，避免 nonce 衝突
  let tail = Promise.resolve();
  const send = (method, params) => {
    const result = tail.then(() => sendCall(provider, contract, method, params, { from: account }));
    tail = result.catch(() => {});
    return result;
  };

  const adapter = {
    async validateBatch(decisions) {
      const receipt = await send("validateBatch", [decisions]);
      const events = parseLogs(contract, receipt.logs);
      const committed = new Set(events.filter(e => e.name === "OrderExecuted").map(e => e.args.requestId));
      // 已被先前的嘗試結算者不會再發事件，需查詢鏈上狀態
      const reported = new Set(events.map(e => e.args.requestId));
      for (const d of decisions) {
        if (!reported.has(d.requestId) && (await contract.getRecord(d.requestId)).executed) committed.add(d.requestId);
      }
      return [...committed];
    },
    async releaseBatch(transfers) {
      const receipt = await send("executeTransferBatch", [transfers]);
      return parseLogs(contract, receipt.logs).filter(e => e.name === "TransferDeferred").map(e => e.args.requestId);
    },
    availableLiquidity: () => contract.availableLiquidity(),
  };

  return { label, chainId: cfg.chainId, provider, contract, address, account, adapter };
}

const toTx = (e, srcChainId) => ({
  requestId: e.args.requestId, sender: e.args.sender, amount: e.args.amount, recipient: e.args.recipient,
  targetChainId: String(e.args.targetChainId), seqNo: e.args.seqNo, readVersion: e.args.readVersion,
  srcChainId, block: Number(e.log.blockNumber),
});

/**
 * 追蹤每條來源鏈尚未完成的交易，推算可安全保存的檢查點。
 * 交易依區塊順序加入 Map，因此第一筆即最舊的未完成交易（O(1)）。
 */
function createProgress() {
  const open = new Map();
  let scanned = -1;
  return {
    add: tx => { if (!open.has(tx.requestId)) open.set(tx.requestId, tx.block); },
    done: tx => open.delete(tx.requestId),
    scannedTo: block => { scanned = block; },
    safeBlock: () => (open.size ? Math.min(scanned, open.values().next().value - 1) : scanned),
  };
}

/** 由檢查點之後的事件重建待辦工作，O(事件數) */
async function recover(chains, occ, progress) {
  const heads = {};
  for (const label of ["A", "B"]) {
    const { provider, contract, chainId, address } = chains[label];
    const from = (await loadCheckpoint(CHECKPOINT, label, provider, address)) + 1;
    const { events, head } = await readAllEvents(provider, contract, from);
    const revealed = new Map(); // requestId -> tx（尚未結算）
    const executed = [];        // 已結算，需確認是否放款
    for (const e of events) {
      if (e.name === "OrderRevealed") revealed.set(e.args.requestId, toTx(e, chainId));
      else if (e.name === "OrderAborted") revealed.delete(e.args.requestId);
      else if (e.name === "OrderExecuted" && BigInt(e.args.sender) !== 0n) {
        const tx = revealed.get(e.args.requestId);
        if (tx) executed.push(tx);
        revealed.delete(e.args.requestId);
      }
    }
    const dst = chains[otherLabel(label)].contract;
    const unreleased = [];
    for (let i = 0; i < executed.length; i += 100) {
      const slice = executed.slice(i, i + 100);
      const released = await Promise.all(slice.map(tx => dst.isReleased(chainId, tx.requestId)));
      slice.forEach((tx, k) => { if (!released[k]) unreleased.push(tx); });
    }
    const todo = [...unreleased, ...revealed.values()].sort((a, b) => a.block - b.block);
    todo.forEach(progress[label].add);
    progress[label].scannedTo(head);
    unreleased.forEach(tx => occ.submitRelease(tx));
    revealed.forEach(tx => occ.submit(tx));
    heads[label] = head;
    console.log(`[Oracle] Recovery chain ${label}: from block ${from}, ${revealed.size} to validate, ${unreleased.length} to release`);
  }
  return heads;
}

async function init() {
  console.log("[Oracle] Initializing AO4C Oracle (bidirectional)...");
  const chains = { A: await connect("A"), B: await connect("B") };
  const progress = { A: createProgress(), B: createProgress() };
  const labelOf = { [chains.A.chainId]: "A", [chains.B.chainId]: "B" };

  const occ = new OccExecutor({
    chains: { [chains.A.chainId]: chains.A.adapter, [chains.B.chainId]: chains.B.adapter },
    askAi: askClaudeConflict,
    aiMode: process.env.AI_MODE || "ambiguous",
    aiFailPolicy: process.env.AI_FAIL_POLICY || "abort",
    batchWindowMs: Number(process.env.BATCH_WINDOW_MS || 50),
    maxBatch: Number(process.env.MAX_BATCH || 100),
    onDone: tx => progress[labelOf[tx.srcChainId]].done(tx),
    log: console.log,
  });

  const heads = await recover(chains, occ, progress);

  for (const label of ["A", "B"]) {
    const { provider, contract, chainId, account } = chains[label];
    watchEvents(provider, contract, {
      fromBlock: heads[label] + 1,
      intervalMs: 50,
      onEvents: events => {
        for (const e of events) {
          if (e.name !== "OrderRevealed") continue;
          const tx = toTx(e, chainId);
          progress[label].add(tx);
          occ.submit(tx);
        }
      },
      onProgress: progress[label].scannedTo,
      onError: err => console.error(`[Oracle] Chain ${label} poll error:`, err.message),
    });
    console.log(`[Oracle] Chain ${label} (logicalId ${chainId}) oracle=${account}`);
  }

  const persist = async () => {
    try {
      await saveCheckpoint(CHECKPOINT, Object.fromEntries(["A", "B"].map(l =>
        [l, { provider: chains[l].provider, address: chains[l].address, block: progress[l].safeBlock() }])));
    } catch (err) {
      console.error("[Oracle] checkpoint:", err.message);
    }
    setTimeout(persist, 2000);
  };
  persist();
  console.log(`[Oracle] Listening on both chains | AI_MODE=${occ.aiMode} AI_FAIL_POLICY=${occ.aiFailPolicy}`);
}

init().catch(err => { console.error("[Oracle] Fatal:", err.message); process.exit(1); });
