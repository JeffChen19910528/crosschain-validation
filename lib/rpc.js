/**
 * lib/rpc.js — JSON-RPC 共用工具（本地 Hardhat 節點，帳號由節點解鎖）
 */
const { ethers } = require("ethers");

function createProvider(url) {
  const provider = new ethers.JsonRpcProvider(url, undefined, { cacheTimeout: -1, batchStallTime: 1 });
  provider.pollingInterval = 100;
  return provider;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 以節點解鎖帳號送出合約呼叫並等待 receipt；交易 revert 時丟出例外。
 * gas 未指定時以 estimateGas × 1.3 計算。
 */
async function sendCall(provider, contract, method, params, { from, value, gas, gasPrice, timeoutMs = 30000 }) {
  const tx = { from, to: contract.target, data: contract.interface.encodeFunctionData(method, params) };
  if (value != null) tx.value = ethers.toQuantity(value);
  if (gasPrice != null) tx.gasPrice = ethers.toQuantity(gasPrice);
  const limit = gas ?? (BigInt(await provider.send("eth_estimateGas", [tx])) * 13n) / 10n;
  tx.gas = ethers.toQuantity(limit);

  const hash = await provider.send("eth_sendTransaction", [tx]);
  const deadline = Date.now() + timeoutMs;
  for (let delay = 2; ; delay = Math.min(delay * 2, 100)) {
    const receipt = await provider.send("eth_getTransactionReceipt", [hash]);
    if (receipt) {
      if (BigInt(receipt.status) !== 1n) throw new Error(`${method} reverted (tx ${hash})`);
      return receipt;
    }
    if (Date.now() > deadline) throw new Error(`${method} receipt timeout (tx ${hash})`);
    await sleep(delay);
  }
}

/** 解析 receipt / getLogs 中屬於指定合約的事件 */
function parseLogs(contract, logs) {
  const target = String(contract.target).toLowerCase();
  const events = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== target) continue;
    const parsed = contract.interface.parseLog(log);
    if (parsed) events.push({ name: parsed.name, args: parsed.args, log });
  }
  return events;
}

/**
 * 以區塊游標輪詢合約事件：不遺漏、不重複，節點暫時斷線後自動接續。
 * onEvents(events) 成功返回後游標才前進。回傳 { stop() }。
 */
function watchEvents(provider, contract, { fromBlock, intervalMs = 150, chunk = 2000, onEvents, onProgress, onError }) {
  let cursor = fromBlock;
  let stopped = false;
  let timer = null;

  async function tick() {
    let behind = false;
    try {
      const head = Number(await provider.send("eth_blockNumber", []));
      if (head + 1 < cursor) cursor = 0; // 節點被重置
      if (head >= cursor) {
        const to = Math.min(head, cursor + chunk - 1);
        const logs = await provider.getLogs({ address: contract.target, fromBlock: cursor, toBlock: to });
        if (logs.length) await onEvents(parseLogs(contract, logs));
        cursor = to + 1;
        if (onProgress) onProgress(to);
        behind = to < head;
      }
    } catch (err) {
      if (onError) onError(err);
    }
    if (!stopped) timer = setTimeout(tick, behind ? 0 : intervalMs);
  }

  tick();
  return { stop() { stopped = true; clearTimeout(timer); } };
}

/** 一次讀完 [fromBlock, head] 的事件（啟動時回補狀態用），O(事件數) */
async function readAllEvents(provider, contract, fromBlock = 0, chunk = 2000) {
  const head = Number(await provider.send("eth_blockNumber", []));
  const events = [];
  for (let from = fromBlock; from <= head; from += chunk) {
    const logs = await provider.getLogs({ address: contract.target, fromBlock: from, toBlock: Math.min(head, from + chunk - 1) });
    for (const e of parseLogs(contract, logs)) events.push(e);
  }
  return { events, head };
}

module.exports = { createProvider, sendCall, parseLogs, watchEvents, readAllEvents, sleep };
