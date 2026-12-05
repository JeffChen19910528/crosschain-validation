const MAX_HISTORY = 200;
const chains = {};               // A / B -> { provider, contract, accounts }
let chainIds = { A: "8545", B: "8546" };
const txHistory = [];
const pending = new Map();       // requestId -> { entry, contract, deadline }（單一輪詢器）
let txCounter = 0;

const $ = id => document.getElementById(id);

async function init() {
  try {
    const chainCfg = await fetch("/api/chains").then(r => r.json());
    chainIds = { A: chainCfg.A.chainId, B: chainCfg.B.chainId };

    for (const label of ["A", "B"]) {
      const art = await fetch(`/build/chain${label}/BridgeNode.json`).then(r => {
        if (!r.ok) throw new Error("合約尚未部署，請先執行 start-chains.sh");
        return r.json();
      });
      const address = Object.values(art.networks).pop().address;
      const provider = new ethers.JsonRpcProvider(`${location.origin}/rpc/chain${label}`, undefined, { cacheTimeout: -1, batchMaxCount: 10 });
      provider.pollingInterval = 250;
      chains[label] = {
        provider,
        contract: new ethers.Contract(address, art.abi, provider),
        accounts: await provider.send("eth_accounts", []),
      };
      $(`addr${label}`).textContent = address;
    }

    updateSelects();
    await refreshAll();
    setStatus("idle", "就緒，等待操作...");
    setInterval(pollPending, 1000);
  } catch (err) {
    setStatus("error", `初始化失敗：${err.message}`);
  }
}

// account[0] 保留給 Oracle，不列為發送帳號
function fillAccounts(select, accounts, first) {
  select.replaceChildren(...accounts.slice(first, 20).map((a, i) => new Option(`account[${i + first}] ${a.slice(0, 8)}...`, a)));
}

function updateSelects() {
  if (!chains.A || !chains.B) return;
  const isAB = $("directionSelect").value === "AB";
  fillAccounts($("senderSelect"), chains[isAB ? "A" : "B"].accounts, 1);
  fillAccounts($("recipientSelect"), chains[isAB ? "B" : "A"].accounts, 0);
}

async function refreshAll() {
  try {
    await Promise.all(["A", "B"].map(async label => {
      const { provider, contract, accounts } = chains[label];
      const [bal, ver, seq, accBal] = await Promise.all([
        contract.getBalance(), contract.globalVersion(), contract.nextSeqNo(), provider.getBalance(accounts[0]),
      ]);
      const fmt = wei => parseFloat(ethers.formatEther(wei)).toFixed(4) + " ETH";
      $(`bal${label}`).textContent    = fmt(bal);
      $(`ver${label}`).textContent    = ver.toString();
      $(`seq${label}`).textContent    = seq.toString();
      $(`accBal${label}`).textContent = fmt(accBal);
    }));
  } catch (err) {
    console.error("[UI] refresh error:", err.message);
  }
}

function addHistory(entry) {
  txHistory.unshift({ index: ++txCounter, timestamp: new Date().toLocaleString("zh-TW"), ...entry });
  if (txHistory.length > MAX_HISTORY) txHistory.pop();
  renderTable();
  return txHistory[0];
}

async function sendTx() {
  const dir       = $("directionSelect").value;
  const sender    = $("senderSelect").value;
  const recipient = $("recipientSelect").value;
  const amountEth = $("amountInput").value;
  if (!sender || !recipient || !(Number(amountEth) > 0)) { setStatus("error", "請填寫所有欄位（金額需大於 0）"); return; }

  const isAB = dir === "AB";
  const src  = chains[isAB ? "A" : "B"];
  $("sendBtn").disabled = true;

  const t0 = Date.now();
  try {
    const amount  = ethers.parseEther(amountEth);
    const salt    = ethers.hexlify(ethers.randomBytes(32));
    const blinded = ethers.solidityPackedKeccak256(["uint256", "uint256"], [amount, salt]);
    const contract = src.contract.connect(await src.provider.getSigner(sender));

    setStatus("pending", "Phase 1: 送出 Commit...", true);
    const r1 = await (await contract.commitOrder(blinded, recipient, chainIds[isAB ? "B" : "A"], { value: amount })).wait();
    const requestId = findEvent(src.contract, r1, "OrderCommitted").args.requestId;

    setStatus("pending", `Phase 2: Reveal 金額（requestId: ${requestId.slice(0, 10)}...）`, true);
    const r2 = await (await contract.revealOrder(requestId, amount, salt)).wait();
    const seqNo = findEvent(src.contract, r2, "OrderRevealed").args.seqNo.toString();

    const entry = addHistory({ dir, seqNo, status: "pending", sender, recipient, amount: amountEth, txHash: r2.hash });
    pending.set(requestId, { entry, contract: src.contract, deadline: Date.now() + 120000 });
    setStatus("success", `Phase 1+2 完成（${Date.now() - t0}ms）SeqNo=${seqNo} | 等待 Oracle Phase 3 驗證...`);
    await refreshAll();
  } catch (err) {
    addHistory({ dir, seqNo: "—", status: "failed", sender, recipient, amount: amountEth, txHash: "—" });
    setStatus("error", `交易失敗：${String(err.shortMessage || err.message).slice(0, 120)}`);
  } finally {
    $("sendBtn").disabled = false;
  }
}

function findEvent(contract, receipt, name) {
  for (const log of receipt.logs) {
    const parsed = contract.interface.parseLog(log);
    if (parsed && parsed.name === name) return parsed;
  }
  throw new Error(`找不到事件 ${name}`);
}

let polling = false;
async function pollPending() {
  if (polling || !pending.size) return;
  polling = true;
  let changed = false;
  try {
    for (const [requestId, { entry, contract, deadline }] of pending) {
      const rec = await contract.getRecord(requestId);
      if (rec.executed) {
        entry.status = "success";
        setStatus("success", `Phase 3 完成！SeqNo=${entry.seqNo} 交易已 Commit`);
      } else if (rec.aborted) {
        entry.status = "abort";
        setStatus("abort", `Phase 3：SeqNo=${entry.seqNo} 被 Abort，款項已退回`);
      } else if (Date.now() < deadline) continue;
      pending.delete(requestId);
      changed = true;
    }
  } catch (err) {
    console.error("[UI] poll error:", err.message);
  } finally {
    polling = false;
  }
  if (changed) { renderTable(); refreshAll(); }
}

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function badge(text, className) {
  const td = document.createElement("td");
  const span = document.createElement("span");
  span.textContent = text;
  span.className = className;
  td.append(span);
  return td;
}

// 一律以 textContent 輸出，避免 XSS
function renderTable() {
  if (!txHistory.length) return;
  $("txTableBody").replaceChildren(...txHistory.map(r => {
    const tr = document.createElement("tr");
    tr.append(
      cell(r.index),
      badge(r.dir === "AB" ? "A→B" : "B→A", `dir-badge dir-${r.dir.toLowerCase()}`),
      cell(r.seqNo),
      badge(r.status, `pill pill-${r.status}`),
      cell(r.sender.slice(0, 8) + "...", "hash"),
      cell(r.recipient.slice(0, 8) + "...", "hash"),
      cell(`${r.amount} ETH`),
      cell(r.txHash !== "—" ? r.txHash.slice(0, 16) + "..." : "—", "hash"),
      cell(r.timestamp),
    );
    return tr;
  }));
}

function setStatus(type, text, busy = false) {
  $("statusBar").className = `status-bar status-${type}`;
  const parts = [text];
  if (busy) {
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    parts.unshift(spinner, " ");
  }
  $("statusText").replaceChildren(...parts);
}

window.addEventListener("DOMContentLoaded", () => {
  $("directionSelect").addEventListener("change", updateSelects);
  $("sendBtn").addEventListener("click", sendTx);
  $("refreshBtn").addEventListener("click", refreshAll);
  $("renderBtn").addEventListener("click", renderTable);
  init();
});
