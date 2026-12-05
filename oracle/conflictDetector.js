/**
 * conflictDetector.js — 確定性衝突規則（O(n)）
 *
 * 可由規則明確判定的衝突不需要詢問 AI：
 *  - 重複的 requestId
 *  - 雙花：同一來源鏈、同一 sender、同一 readVersion 視窗內的後續交易
 * 無法由規則判定的「語意模糊」案例交給 AI：
 *  - 雙向等額對沖：A 鏈 X→Y 與 B 鏈 Y→X 金額相同（可能的循環價值流）
 */

/**
 * @param {object[]} batch 依處理順序排列的交易
 * @returns {{ conflicts: Map<string,string>, ambiguous: Set<string> }}
 */
function detectConflicts(batch) {
  const conflicts = new Map();
  const ambiguous = new Set();
  const seenIds = new Set();
  const windows = new Set();
  const flows = new Map(); // "src|from|to|amount" -> { ids, next }

  for (const tx of batch) {
    if (seenIds.has(tx.requestId)) continue; // 重複事件：只保留第一次
    seenIds.add(tx.requestId);

    const sender = tx.sender.toLowerCase();
    const window = `${tx.srcChainId}|${sender}|${tx.readVersion}`;
    if (windows.has(window)) {
      conflicts.set(tx.requestId, "Double spend: same sender in same readVersion window");
      continue;
    }
    windows.add(window);

    const recipient = tx.recipient.toLowerCase();
    const mirror = flows.get(`${tx.targetChainId}|${recipient}|${sender}|${tx.amount}`);
    if (mirror && mirror.next < mirror.ids.length) {
      ambiguous.add(tx.requestId);
      ambiguous.add(mirror.ids[mirror.next++]); // 游標前進，避免 shift() 的 O(n)
      continue;
    }
    const key = `${tx.srcChainId}|${sender}|${recipient}|${tx.amount}`;
    if (!flows.has(key)) flows.set(key, { ids: [], next: 0 });
    flows.get(key).ids.push(tx.requestId);
  }

  return { conflicts, ambiguous };
}

module.exports = { detectConflicts };
