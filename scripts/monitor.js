/**
 * monitor.js — AO4C 即時監控（雙向，三階段事件 + AI Agent 衝突判定）
 */
const fs   = require("fs");
const path = require("path");
const { CHAINS, ROOT }                = require("../lib/chains");
const { loadContract }                = require("../lib/contractArtifact");
const { createProvider, watchEvents } = require("../lib/rpc");

const AI_LOG = path.join(ROOT, "logs/ai-decisions.jsonl");

const C = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  green: "\x1b[32m", cyan: "\x1b[36m", yellow: "\x1b[33m",
  red: "\x1b[31m", purple: "\x1b[35m", blue: "\x1b[34m", orange: "\x1b[33m",
};

const stats = { committed: 0, aborted: 0, pending: 0, revealed: 0, released: 0, startTime: Date.now() };
const aiStats = { batches: 0, aiCommits: 0, aiAborts: 0, errors: 0, lastBatchTime: null, lastElapsedMs: null };
let aiLogOffset = 0;
let aiLogTail = "";

function ts()             { return new Date().toLocaleTimeString("zh-TW", { hour12: false }); }
function shortAddr(addr)  { return addr ? `${addr.slice(0,6)}...${addr.slice(-4)}` : "—"; }
function formatEth(wei)   { return (Number(wei) / 1e18).toFixed(4) + " ETH"; }
// 鏈上字串可能含終端機控制碼，輸出前移除
function clean(text)      { return String(text ?? "").replace(/\p{Cc}/gu, " "); }

function printStats() {
  const elapsed = (Date.now() - stats.startTime) / 1000;
  const tps = elapsed > 0 ? (stats.released / elapsed).toFixed(3) : "0.000";
  process.stdout.write(
    `\r${C.dim}[統計]${C.reset} ` +
    `Revealed:${C.yellow}${stats.revealed}${C.reset} ` +
    `Committed:${C.green}${stats.committed}${C.reset} ` +
    `Released:${C.green}${stats.released}${C.reset} ` +
    `Aborted:${C.red}${stats.aborted}${C.reset} ` +
    `Pending:${C.purple}${stats.pending}${C.reset} ` +
    `TPS:${C.cyan}${tps}${C.reset} ` +
    `Time:${C.dim}${elapsed.toFixed(0)}s${C.reset}   `
  );
}

// 只讀取 log 新增的位元組（每次輪詢 O(新增量)，而非整檔重讀）
function readNewAiLines() {
  if (!fs.existsSync(AI_LOG)) return [];
  const size = fs.statSync(AI_LOG).size;
  if (size < aiLogOffset) { aiLogOffset = 0; aiLogTail = ""; } // 檔案被清空
  if (size === aiLogOffset) return [];
  const buf = Buffer.alloc(size - aiLogOffset);
  const fd  = fs.openSync(AI_LOG, "r");
  try { fs.readSync(fd, buf, 0, buf.length, aiLogOffset); } finally { fs.closeSync(fd); }
  aiLogOffset = size;
  const lines = (aiLogTail + buf.toString("utf8")).split("\n");
  aiLogTail = lines.pop();
  return lines.filter(l => l.trim());
}

function pollAiLog() {
  try {
    for (const line of readNewAiLines()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      if (entry.type === "batch_start") {
        console.log(`\n${C.yellow}[AI▶ START ]${C.reset} ${ts()} 批次大小=${C.bold}${entry.size}${C.reset} seqNos=[${entry.seqNos.join(", ")}]`);

      } else if (entry.type === "ai_result") {
        aiStats.batches++;
        aiStats.aiCommits += entry.commits;
        aiStats.aiAborts  += entry.aborts;
        aiStats.lastBatchTime = new Date(entry.time).toLocaleTimeString("zh-TW", { hour12: false });
        aiStats.lastElapsedMs = entry.elapsed_ms;

        const abortStr = (entry.abort_details || []).map(a => `seqNo=${a.seqNo}:${clean(a.note)}`).join("; ");
        console.log(
          `\n${C.green}[AI✔ DONE  ]${C.reset} ${ts()} ` +
          `耗時=${C.cyan}${entry.elapsed_ms}ms${C.reset} ` +
          `commit=${C.green}${entry.commits}${C.reset} ` +
          `abort=${entry.aborts > 0 ? C.red : C.dim}${entry.aborts}${C.reset}` +
          (abortStr ? ` ${C.red}${abortStr}${C.reset}` : "")
        );

      } else if (entry.type === "ai_error") {
        aiStats.errors++;
        console.log(`\n${C.red}[AI✘ ERROR ]${C.reset} ${ts()} 耗時=${entry.elapsed_ms}ms err=${C.red}${clean(entry.error).slice(0, 120)}${C.reset} → 依 AI_FAIL_POLICY=${clean(entry.policy)} 處理`);
      }

      printStats();
    }
  } catch (err) {
    console.error("[Monitor] AI log:", err.message);
  }
}

async function main() {
  console.clear();
  console.log(`${C.bold}${C.cyan}╔══════════════════════════════════════════════════╗${C.reset}`);
  console.log(`${C.bold}${C.cyan}║  AO4C Cross-Chain Lab — 即時監控（含 AI Agent）  ║${C.reset}`);
  console.log(`${C.bold}${C.cyan}╚══════════════════════════════════════════════════╝${C.reset}\n`);
  console.log(`${C.dim}事件圖示：[A/B REVEAL] Phase2 ｜ [A/B COMMIT] 來源鏈結算 ｜ [A/B RELEASE] 目標鏈放款 ｜ [A/B ABORT] 退款${C.reset}`);
  console.log(`${C.dim}AI  圖示：[AI▶ START] 模糊案例送審 ｜ [AI✔ DONE] 判定完成 ｜ [AI✘ ERROR] 呼叫失敗${C.reset}\n`);

  const chains = {};
  for (const [label, color] of [["A", C.blue], ["B", C.purple]]) {
    const provider = createProvider(CHAINS[label].rpcUrl);
    const { contract, address } = loadContract(provider, CHAINS[label].buildPath);
    chains[label] = { provider, contract, address };
    console.log(`${color}[${label}]${C.reset} BridgeNode: ${C.cyan}${address}${C.reset}`);

    const onEvent = ({ name, args }) => {
      if (name === "OrderRevealed") {
        stats.revealed++; stats.pending++;
        console.log(`\n${color}[${label} REVEAL ]${C.reset} ${ts()} seqNo=${C.bold}${args.seqNo}${C.reset} from=${C.cyan}${shortAddr(args.sender)}${C.reset} ${formatEth(args.amount)} →chain${args.targetChainId}`);
      } else if (name === "OrderExecuted") {
        const isRelease = BigInt(args.sender) === 0n; // 目標鏈放款
        if (isRelease) stats.released++;
        else { stats.committed++; if (stats.pending > 0) stats.pending--; }
        console.log(`\n${C.green}[${label} ${isRelease ? "RELEASE" : "COMMIT "}]${C.reset} ${ts()} seqNo=${C.bold}${isRelease ? "—" : args.seqNo}${C.reset} →${C.cyan}${shortAddr(args.recipient)}${C.reset} ${formatEth(args.amount)} ver=${args.newGlobalVersion}`);
      } else if (name === "OrderAborted") {
        stats.aborted++; if (stats.pending > 0) stats.pending--;
        console.log(`\n${C.red}[${label} ABORT  ]${C.reset} ${ts()} seqNo=${C.bold}${args.seqNo}${C.reset} refund→${C.cyan}${shortAddr(args.sender)}${C.reset} ${formatEth(args.amount)} reason=${C.red}${clean(args.reason)}${C.reset}`);
      }
    };

    const head = Number(await provider.send("eth_blockNumber", []));
    watchEvents(provider, contract, {
      fromBlock: head + 1,
      onEvents: events => { events.forEach(onEvent); printStats(); },
    });
  }

  const aiLogStatus = fs.existsSync(AI_LOG) ? `${C.green}找到${C.reset}` : `${C.yellow}等待 Oracle 啟動...${C.reset}`;
  console.log(`\n${C.green}[監控中]${C.reset} 等待交易... AI決策日誌: ${aiLogStatus}\n`);
  printStats();

  // 每秒輪詢 AI Agent log
  setInterval(pollAiLog, 1000);

  setInterval(async () => {
    try {
      const [bA, bB, vA, vB] = await Promise.all([
        chains.A.provider.getBalance(chains.A.address), chains.B.provider.getBalance(chains.B.address),
        chains.A.contract.globalVersion(), chains.B.contract.globalVersion(),
      ]);
      console.log(`\n${C.dim}[快照]${C.reset} ${ts()} A=${C.yellow}${formatEth(bA)}${C.reset} verA=${vA} | B=${C.green}${formatEth(bB)}${C.reset} verB=${vB} | AI批次=${C.yellow}${aiStats.batches}${C.reset} AI衝突=${C.red}${aiStats.aiAborts}${C.reset} 錯誤=${aiStats.errors}`);
      printStats();
    } catch (err) {
      console.error("[Monitor] snapshot:", err.message);
    }
  }, 10000);

  process.on("SIGINT", () => {
    const elapsed = ((Date.now() - stats.startTime) / 1000).toFixed(1);
    console.log(`\n\n${C.bold}=== 監控結束 ===${C.reset}`);
    console.log(`執行時間: ${elapsed}s`);
    console.log(`鏈上事件  → Revealed:${stats.revealed} | Committed:${stats.committed} | Released:${stats.released} | Aborted:${stats.aborted} | Pending:${stats.pending}`);
    console.log(`AI Agent  → 觸發批次:${aiStats.batches} | AI判定commit:${aiStats.aiCommits} | AI判定abort:${aiStats.aiAborts} | 呼叫失敗:${aiStats.errors}`);
    if (aiStats.lastBatchTime) console.log(`最後AI判定: ${aiStats.lastBatchTime} (耗時 ${aiStats.lastElapsedMs}ms)`);
    process.exit(0);
  });
}

main().catch(err => { console.error("[Monitor] 啟動失敗:", err.message); process.exit(1); });
