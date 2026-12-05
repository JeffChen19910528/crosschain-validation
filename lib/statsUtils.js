/**
 * lib/statsUtils.js — Spearman 相關係數 / 排名 / 分組 / Excel 表頭樣式
 */

/** 排名（1 起算），同值取平均排名。O(n log n) */
function getRanks(arr, descending = false) {
  const nums = arr.map(Number);
  const order = nums.map((_, i) => i).sort((a, b) => (descending ? nums[b] - nums[a] : nums[a] - nums[b]));
  const ranks = new Array(nums.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && nums[order[end]] === nums[order[start]]) end++;
    const rank = (start + 1 + end) / 2;
    for (let k = start; k < end; k++) ranks[order[k]] = rank;
    start = end;
  }
  return ranks;
}

/** Spearman ρ = 排名的 Pearson 相關係數（有同值時仍正確）。任一序列為常數時回傳 0 */
function spearman(arrX, arrY) {
  const n = arrX.length;
  if (n < 2) return 0;
  const rankX = getRanks(arrX);
  const rankY = getRanks(arrY);
  const mean = (n + 1) / 2;
  let cov = 0, varX = 0, varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rankX[i] - mean;
    const dy = rankY[i] - mean;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  return varX && varY ? cov / Math.sqrt(varX * varY) : 0;
}

/** 單次走訪分組，O(n) */
function groupBy(items, keyFn) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFn(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function styleHeader(sheet, color = "FF2C5F8A") {
  sheet.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
    cell.alignment = { horizontal: "center" };
  });
  sheet.getRow(1).height = 20;
}

module.exports = { getRanks, spearman, groupBy, styleHeader };
