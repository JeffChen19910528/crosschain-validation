/**
 * lib/checkpoint.js — Oracle 回補檢查點
 *
 * 記錄「此區塊（含）之前的交易皆已處理完畢」，重啟時只需讀取之後的事件。
 * 同時保存區塊 hash：鏈被重置或重新部署時檢查點自動失效，退回完整回補。
 */
const fs   = require("fs");
const path = require("path");

const blockHash = async (provider, block) =>
  (await provider.send("eth_getBlockByNumber", ["0x" + block.toString(16), false]))?.hash;

async function loadCheckpoint(file, key, provider, address) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"))[key];
    if (saved && saved.address === address && saved.hash === await blockHash(provider, saved.block)) return saved.block;
  } catch (err) {
    if (err.code !== "ENOENT") console.error("[Checkpoint] ignored:", err.message);
  }
  return -1;
}

async function saveCheckpoint(file, entries) {
  const data = {};
  for (const [key, { provider, address, block }] of Object.entries(entries)) {
    if (block >= 0) data[key] = { address, block, hash: await blockHash(provider, block) };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(data));
  fs.renameSync(file + ".tmp", file); // 原子替換，避免寫到一半中斷
}

module.exports = { loadCheckpoint, saveCheckpoint };
