/**
 * sender.js — AO4C 雙向併發壓力測試
 * Phase1 commitOrder → Phase2 revealOrder → 追蹤 Oracle Phase3（結算 + 目標鏈放款）
 *
 * 參數：--duration 秒 --concurrency N --amount ETH --report-dir DIR
 *       --wait true|false   true（預設）：等放款完成才讓該 sender 送下一筆，量測端到端效能
 *                           false：只管送出（同一 sender 會連續送單，觸發 OCC 衝突）
 *       --settle-timeout 秒（預設 30）
 */
require("dotenv").config({ path: __dirname + "/../oracle/.env" });
const { ethers }      = require("ethers");
const ReportGenerator = require("./report-generator");
const { CHAINS }       = require("../lib/chains");
const { loadContract } = require("../lib/contractArtifact");
const { parseArgs }    = require("../lib/cliArgs");
const { createProvider, sendCall, parseLogs, watchEvents } = require("../lib/rpc");

const args           = parseArgs(process.argv.slice(2));
const DURATION       = parseInt(args.duration    || "60", 10) * 1000;
const CONCURRENCY    = parseInt(args.concurrency || "5", 10);
const AMOUNT_ETH     = args.amount || "0.001";
const REPORT_DIR     = args["report-dir"] || "./reports";
const WAIT           = args.wait !== "false";
const SETTLE_TIMEOUT = parseInt(args["settle-timeout"] || "30", 10) * 1000;

/** requestId -> 結算結果；單一事件監看器分派，查找 O(1) */
function createTracker() {
  const entries = new Map();
  const get = id => {
    let e = entries.get(id);
    if (!e) {
      e = {};
      e.done = new Promise(resolve => (e.resolve = resolve));
      entries.set(id, e);
    }
    return e;
  };
  const onEvents = events => {
    for (const { name, args: a } of events) {
      if (name === "OrderAborted") get(a.requestId).resolve({ settlement: "abort", at: Date.now(), reason: a.reason });
      else if (name === "OrderExecuted" && BigInt(a.sender) === 0n) get(a.requestId).resolve({ settlement: "released", at: Date.now() });
    }
  };
  const wait = (id, ms) => {
    let timer;
    const timeout = new Promise(r => (timer = setTimeout(() => r({ settlement: "unsettled" }), ms)));
    return Promise.race([get(id).done, timeout]).finally(() => { clearTimeout(timer); entries.delete(id); });
  };
  return { onEvents, wait };
}

async function connect(label, tracker) {
  const cfg = CHAINS[label];
  const provider = createProvider(cfg.rpcUrl);
  const { contract } = loadContract(provider, cfg.buildPath);
  const accounts = await provider.send("eth_accounts", []);
  const head = Number(await provider.send("eth_blockNumber", []));
  const watcher = watchEvents(provider, contract, {
    fromBlock: head + 1, intervalMs: 50, onEvents: tracker.onEvents,
    onError: err => console.error(`[Stress] poll ${label}:`, err.message),
  });
  // account[0] 為 Oracle，不用來發單
  return { label, cfg, provider, contract, accounts, senders: accounts.slice(1), next: 0, watcher };
}

async function main() {
  const tracker = createTracker();
  const A = await connect("A", tracker);
  const B = await connect("B", tracker);

  if (WAIT && CONCURRENCY > A.senders.length) {
    console.log(`[Stress] 注意：concurrency 超過可用 sender 數 ${A.senders.length}，同一 sender 併發送單會觸發 OCC 衝突`);
  }

  const startTime = Date.now();
  const results   = [];
  const waiting   = [];
  let txCount = 0, successCount = 0, failCount = 0;

  console.log(`[Stress] concurrency=${CONCURRENCY} duration=${DURATION / 1000}s amount=${AMOUNT_ETH}ETH wait=${WAIT}`);

  async function oneTx() {
    const idx  = txCount++;
    const isAB = Math.random() > 0.5;
    const src  = isAB ? A : B;
    const dst  = isAB ? B : A;
    const sender    = src.senders[src.next++ % src.senders.length]; // 輪替取用
    const recipient = dst.accounts[0];
    // 隨機 gasPrice（10~109 Gwei）：模擬礦工依 gas 排序的 TOD 場景
    const gasGwei   = Math.floor(Math.random() * 100) + 10;
    const gasPrice  = ethers.parseUnits(String(gasGwei), "gwei");
    const amount    = ethers.parseEther(AMOUNT_ETH);
    const salt      = ethers.hexlify(ethers.randomBytes(32));
    const blinded   = ethers.solidityPackedKeccak256(["uint256", "uint256"], [amount, salt]);

    const t0 = Date.now();
    const row = { index: idx, direction: isAB ? "A→B" : "B→A", sender, recipient, amount: AMOUNT_ETH, gasGwei, timestamp: new Date(t0).toISOString() };
    results.push(row);
    try {
      const r1 = await sendCall(src.provider, src.contract, "commitOrder", [blinded, recipient, dst.cfg.chainId],
        { from: sender, value: amount, gas: 300000n, gasPrice });
      const requestId = parseLogs(src.contract, r1.logs).find(e => e.name === "OrderCommitted").args.requestId;
      const r2 = await sendCall(src.provider, src.contract, "revealOrder", [requestId, amount, salt],
        { from: sender, gas: 200000n, gasPrice });
      const revealed = parseLogs(src.contract, r2.logs).find(e => e.name === "OrderRevealed");
      Object.assign(row, { status: "revealed", seqNo: revealed.args.seqNo.toString(), txHash: r2.transactionHash, latency: Date.now() - t0 });
      successCount++;

      const settled = tracker.wait(requestId, SETTLE_TIMEOUT).then(s => {
        row.settlement = s.settlement;
        row.settleMs = s.at ? s.at - t0 : null;
        if (s.reason) row.error = s.reason;
      });
      if (WAIT) await settled;
      else waiting.push(settled);

      if (idx % 200 === 0) {
        const elapsed = (Date.now() - startTime) / 1000;
        console.log(`[Stress] tx=${idx} revealed=${successCount} fail=${failCount} elapsed=${elapsed.toFixed(1)}s tps=${(successCount / elapsed).toFixed(1)}`);
      }
    } catch (err) {
      failCount++;
      Object.assign(row, { status: "failed", error: err.message.slice(0, 200), latency: Date.now() - t0 });
    }
  }

  // 固定大小的 worker pool：背壓自然成立，不需累積未完成的 promise
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (Date.now() - startTime < DURATION) await oneTx();
  }));
  const sendMs = Date.now() - startTime;
  await Promise.all(waiting);
  const totalMs = Date.now() - startTime;
  A.watcher.stop(); B.watcher.stop();

  const count = { released: 0, abort: 0, unsettled: 0 };
  const e2e = [];
  for (const r of results) {
    if (r.settlement) count[r.settlement]++;
    if (r.settlement === "released") e2e.push(r.settleMs);
  }
  e2e.sort((a, b) => a - b);
  const pct = p => (e2e.length ? e2e[Math.max(0, Math.ceil(p * e2e.length) - 1)] : 0);
  const tps = (successCount / (sendMs / 1000)).toFixed(3);
  const settledTps = (count.released / (totalMs / 1000)).toFixed(3);

  console.log("\n========== AO4C Stress Test Summary ==========");
  console.log(`Total Sent   : ${txCount}`);
  console.log(`Phase1+2 OK  : ${successCount}`);
  console.log(`Failed       : ${failCount}`);
  console.log(`Released     : ${count.released}`);
  console.log(`OCC Aborted  : ${count.abort}`);
  console.log(`Unsettled    : ${count.unsettled}`);
  console.log(`Duration     : ${(totalMs / 1000).toFixed(2)}s`);
  console.log(`Throughput   : ${tps} TPS (Phase1+2)`);
  console.log(`End-to-end   : ${settledTps} TPS, p50=${pct(0.5)}ms p95=${pct(0.95)}ms p99=${pct(0.99)}ms`);
  console.log("==============================================\n");

  await new ReportGenerator().generate(results, {
    totalTx: txCount, success: successCount, fail: failCount, occAbort: count.abort,
    released: count.released, unsettled: count.unsettled, settledTps: parseFloat(settledTps),
    e2eP50: pct(0.5), e2eP95: pct(0.95),
    durationMs: totalMs, tps: parseFloat(tps),
    concurrency: CONCURRENCY, amountEth: AMOUNT_ETH, reportDir: REPORT_DIR,
  });

  process.exit(0);
}

main().catch(err => { console.error("[Stress] Fatal:", err.message); process.exit(1); });
