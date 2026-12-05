# AO4C Cross-Chain Lab

**AI-Augmented Optimistic Cross-Chain Concurrency Control**

雙向跨鏈交易實驗環境，實作 AO4C 演算法架構，用於學術研究與效能實驗。

---

## 架構說明

### 解決的問題

| 問題 | 機制 | 實作位置 |
|------|------|----------|
| TOD（Transaction Ordering Dependence） | reveal 時依 EVM 執行序遞增賦予 seqNo（**仍受出塊者排序影響**，見[已知限制](SECURITY_AUDIT.md#未修復--剩餘風險)） | `BridgeNode.revealOrder()` |
| Front-Running | Commit-Reveal；押金可高於實際金額以隱藏金額，reveal 時退還差額 | `commitOrder()` / `revealOrder()` |
| 雙花 | 每個 sender 的 OCC version + 每筆只能結算 / 放款一次 + 確定性衝突規則 | `BridgeNode` / `oracle/conflictDetector.js` |
| 資金安全 | 押金與流動性分帳、逾時自行退款、推送失敗改為待領 | `refundExpired()` / `withdrawTo()` |
| 語意層衝突 | 規則無法判定的案例（雙向等額對沖）交給 Claude Code CLI | `oracle/aiConflictAgent.js` |

### AO4C 三階段 OCC 演算法

```
Phase 1 — Order Commitment
  commitOrder(blindedAmount, recipient, targetChainId) 並存入押金（>= 實際金額）
  readVersion = senderVersion[sender]（OCC read-set stamp）

Phase 2 — Reveal & Ordering
  revealOrder(requestId, amount, salt)
  驗證 hash 且 amount <= 押金，退還差額，賦予 seqNo

Phase 3 — Validation & Execution（Oracle）
  批次收集 → 規則偵測 O(n) → 模糊案例送 AI（不阻塞其他交易）
  來源鏈 validateBatch()：senderVersion 不符或判定衝突 → 退款
  只有發出 OrderExecuted 的交易 → 目標鏈 executeTransferBatch() 放款

逾時（1 小時）仍未結算 → 使用者呼叫 refundExpired() 取回押金
```

### 架構分層

```
┌─────────────────────────────────────────────────────┐
│  智能合約層（BridgeNode.sol）                        │
│  · AO4C 演算法核心，鏈上執行，完全可驗證             │
│  · 兩條鏈部署同一份合約，雙向對稱                    │
│  · 三階段 OCC、批次結算 / 放款、押金分帳            │
├─────────────────────────────────────────────────────┤
│  Oracle 中繼層（oracle/oracle.js）                   │
│  · 規則衝突偵測、批次管線、重試與重啟回補            │
│  · 以區塊游標輪詢雙鏈事件                            │
│  · AI 判定結果寫入 logs/ai-decisions.jsonl           │
├─────────────────────────────────────────────────────┤
│  AI Agent 層（oracle/aiConflictAgent.js）            │
│  · Claude Code CLI（月訂閱）                         │
│  · 只審查規則無法判定的模糊案例                      │
│  · 回傳 { commits: [...], aborts: [{id, note}] }     │
├─────────────────────────────────────────────────────┤
│  共用模組層（lib/）                                  │
│  · 雙鏈設定、RPC、artifact、檢查點、統計、CLI 參數   │
│  · 供 oracle / scripts / stress-test / ui 共用       │
│  · 避免 chainId、RPC URL、Spearman 等邏輯多處重複    │
└─────────────────────────────────────────────────────┘
```

### 共用模組（`lib/`）

| 模組 | 職責 |
|------|------|
| `lib/chains.js` | 雙鏈 RPC URL、邏輯 chainId、build artifact 路徑 |
| `lib/rpc.js` | Provider、送交易並等 receipt、事件解析與區塊游標輪詢 |
| `lib/checkpoint.js` | Oracle 回補檢查點 |
| `lib/contractArtifact.js` | 讀取 build artifact 並建立 ethers Contract |
| `lib/statsUtils.js` | 排名、Spearman、分組、Excel 表頭樣式 |
| `lib/cliArgs.js` | `--key value` 參數解析 |

安全檢測與壓力測試結果見 [SECURITY_AUDIT.md](SECURITY_AUDIT.md)。

---

## 環境需求

| 工具 | 版本 | 說明 |
|------|------|------|
| Node.js | >= 18 | 建議 20.x |
| npm | >= 9 | |
| Claude Code CLI | latest | `npm install -g @anthropic-ai/claude-code` |
| Claude Code 帳號 | 月訂閱 | AI Agent 衝突驗證必要 |

---

## 安裝

```bash
# 1. 進入專案目錄
cd crosschain

# 2. 環境檢測與自動安裝依賴
bash scripts/check-env.sh

# 3. 安裝 npm 套件
npm install

# 4. 安裝並登入 Claude Code CLI（AI Agent 必要）
npm install -g @anthropic-ai/claude-code
claude          # 完成登入
claude --output-format json -p "test"   # 驗證可用
```

---

## 啟動

### 完整流程

```bash
# Terminal 1：啟動雙鏈 + 部署合約 + 啟動 Oracle
bash scripts/start-chains.sh

# Terminal 2：即時監控（選用）
bash scripts/monitor.sh

# Terminal 3：啟動 Web UI
bash scripts/start-ui.sh
# 瀏覽器開啟 http://localhost:3000
```

### 確認服務狀態

```bash
bash scripts/status.sh
```

預期輸出：
```
Chain A (port 8545)
  [UP]   RPC reachable — blockNumber: N
  [UP]   Process running (PID XXXX)

Chain B (port 8546)
  [UP]   RPC reachable — blockNumber: N
  [UP]   Process running (PID XXXX)

Oracle
  [UP]   Process running (PID XXXX)

BridgeNode Contracts
  [UP]   BridgeNode (Chain A): 0x...
  [UP]   BridgeNode (Chain B): 0x...

AI Agent (Claude Code CLI)
  [UP]   claude CLI: X.X.X
```

---

## 測試

```bash
npm test
```

32 項測試，涵蓋合約（排序、押金上限、OCC 衝突、批次冪等、退款、拒收款合約、流動性分帳）、
衝突偵測、批次管線（飢餓、重試、AI 失敗與不阻塞）、AI 回覆驗證、統計函數與 UI 伺服器防護。

---

## 壓力測試

```bash
# 需先啟動雙鏈與 Oracle
# 語法：bash scripts/auto-stress-test.sh [秒數] [併發數] [每筆ETH]
bash scripts/auto-stress-test.sh 60 10 0.001

# 預設值：600秒，10併發，0.001 ETH/筆
bash scripts/auto-stress-test.sh
```

壓測量測完整流程（commit → reveal → 結算 → 目標鏈放款），使用 account[1..199]（account[0] 保留給 Oracle）。
預設每筆等放款完成才結束；直接執行 `node stress-test/sender.js --wait false` 可只管送單。
每筆交易使用 **10~109 Gwei 的隨機 gasPrice**。

> TOD 防護實驗（`tod-test.js`）使用 **5~200 Gwei 隨機不重複 gasPrice**，批次內每筆 gas 各異，以最大化排名多樣性，確保 Spearman 分析結果有效。

測試完成後，Excel 報表自動儲存至 `reports/` 目錄，包含：

| 工作表 | 內容 |
|--------|------|
| **摘要 Summary** | TPS、延遲統計（P50/P95/P99）、放款數、端到端延遲、OCC Abort 數量 |
| **交易明細 Detail** | 每筆交易的 seqNo、狀態、方向、延遲、**Gas (Gwei)** |
| **每秒 TPS** | 逐秒吞吐量 |
| **每分鐘 TPS（折線圖）** | 每分鐘成功交易數、平均 TPS、累計 TPS、**Gas 最小/最大/平均 (Gwei)** |
| **方向統計 Direction** | A→B 與 B→A 各自的成功率 |

### Gas 欄位說明（TOD 驗證用）

「交易明細」的 `Gas (Gwei)` 欄位與「每分鐘 TPS」的 Gas 統計欄位，記錄每筆 / 每分鐘交易實際送出的 gasPrice。若每分鐘的 Gas 最小值與最大值差距明顯（例如 5 Gwei vs 200 Gwei），代表 TOD 場景有效模擬，可搭配 TOD 實驗的 Spearman 分析進一步確認 seqNo 獨立性。

---

## TOD 防護實驗

### 執行 TOD 實驗

```bash
# 語法：bash scripts/run-tod-test.sh [批次大小] [持續分鐘] [金額ETH] [方向] [衝突率]

# 預設：30% 隨機衝突（符合現實情境）
bash scripts/run-tod-test.sh 10 10 0.001 AB

# 無衝突（與 lock-based 方案的基準比較）
bash scripts/run-tod-test.sh 10 10 0.001 AB 0.0

# 30% 隨機衝突（明確指定，與預設等價）
bash scripts/run-tod-test.sh 10 10 0.001 AB 0.3

# 高衝突壓力測試
bash scripts/run-tod-test.sh 10 10 0.001 AB 0.7
```

**參數說明：**

| 參數 | 預設值 | 說明 |
|------|--------|------|
| 批次大小 | 10 | 每輪同時送出的交易數 |
| 持續分鐘 | 10 | 實驗持續時間（分鐘） |
| 金額 ETH | 0.001 | 每筆轉帳金額 |
| 方向 | AB | `AB`（A→B）或 `BA`（B→A） |
| 衝突率 | 0.3 | `0.0`～`1.0`；每筆交易複用批次內已出現 sender 的機率 |

**衝突率設計說明：**

衝突以「複用 sender」的方式隨機產生，模擬真實情境中偶發的雙花攻擊：

| 衝突率 | 行為 | 用途 |
|--------|------|------|
| `0.0` | 每筆 sender 全不同，無衝突 | 與 lock-based 基準比較 |
| `0.1` | 約 10% 交易觸發衝突 | 低衝突現實情境 |
| `0.3` | 約 30% 交易觸發衝突 | 預設，中等壓力 |
| `0.7` | 約 70% 交易觸發衝突 | 高衝突惡意攻擊模擬 |
| `1.0` | 全部 sender 相同 | 最壞情況壓力測試 |

> **注意：** 同 sender 衝突由規則與合約判定，不依賴批次大小。若要讓 AI 審查所有交易，請設 `AI_MODE=always`（可視需要加大 `BATCH_WINDOW_MS`）。

**關於 `[AI✘ ERROR]`：** AI 逾時或回覆格式錯誤時，模糊案例依 `AI_FAIL_POLICY`（預設 `abort` 退款）處理。

**轉帳流程（A→B）：**

```
使用者 → commitOrder → revealOrder (A鏈)
Oracle → validateBatch (A鏈)  → 衝突則退款
       → executeTransferBatch (B鏈) → recipient 收到 ETH
```

同一 sender 在同一 `readVersion` 視窗內的多筆交易，只有第一筆會成功，其餘 abort 退款；不同 sender 之間互不影響。

> **限制：** 本地 Hardhat 逐筆出塊、不依 gasPrice 排序，因此低 Spearman 係數不能證明可抵抗真實出塊者的排序攻擊。

### Excel 報表內容（TOD 實驗）

測試完成後報表自動儲存至 `reports/ao4c-tod-experiment-YYYYMMDD-HHmmss.xlsx`：

| 工作表 | 內容 |
|--------|------|
| **摘要 Summary** | 實驗參數、批次數、時長、**總送出筆數、成功/失敗筆數、成功率、TPS**、Spearman 三組係數、TOD 防護結論 |
| **原始數據 Raw Data** | 每筆交易的 gasPrice/gasPrice排名、txIndex/txIndex排名、seqNo/seqNo排名、sender、requestId |
| **排名對比 Ranking** | gasPrice 排名 vs seqNo 排名，標示 AO4C 修正筆數 |
| **Spearman by Round** | 每輪三組 Spearman 係數、TOD 防護是否成立 |
| **每輪交易量（折線圖）** | 每輪成功/失敗數、TPS、AO4C 修正率 |
| **每分鐘吞吐量** | 每分鐘送出/成功/失敗數、**每分鐘 TPS**、累計成功筆數、**累計 TPS** |

### 判讀 Spearman 係數

```
Spearman(gasPrice, seqNo) = ρ

ρ 接近  0：gasPrice 與 seqNo 無相關 → TOD 防護有效 ✓
ρ 接近  1：gasPrice 高的交易 seqNo 也小（正相關）→ 礦工排序影響 AO4C
ρ 接近 -1：gasPrice 高的交易 seqNo 反而大（負相關）→ 反向影響

判斷標準：|ρ| < 0.3 視為無顯著相關，TOD 防護成立
```

---

## 即時監控說明

`bash scripts/monitor.sh` 啟動後同時監控兩個來源：

### 區塊鏈事件（Phase 2 / 3）

```
[A REVEAL ] seqNo=5 from=0xabc...  0.0010 ETH →chainB   ← Phase 2 完成
[B COMMIT ] seqNo=5 →0xdef...      0.0010 ETH ver=12     ← Phase 3 Commit
[A ABORT  ] seqNo=7 refund→0xabc   0.0010 ETH reason=... ← Phase 3 Abort
```

### AI Agent 衝突判定

```
[AI▶ START] 批次大小=2 seqNos=[5, 0]               ← 模糊案例送審
[AI✔ DONE ] 耗時=5518ms commit=1 abort=1 ...        ← 判定完成
[AI✘ ERROR] ... → 依 AI_FAIL_POLICY=abort 處理      ← 逾時或回覆無效
```

### 統計列

```
[統計] Revealed:N  Committed:N  Released:N  Aborted:N  Pending:N  TPS:N.NNN  Time:Ns
```

每 10 秒輸出一次快照，包含 AI 批次/衝突/錯誤詳細數字：

```
[快照] HH:MM:SS A=X.XXXX ETH verA=N | B=X.XXXX ETH verB=N | AI批次=N AI衝突=N 錯誤=N
```

### AI 判定日誌

Oracle 將每次 AI 判定結果寫入 `logs/ai-decisions.jsonl`（JSON Lines 格式），monitor 每秒輪詢此檔案並即時顯示。每次執行 `monitor.sh` 會自動清除舊日誌。

---

## 重啟 Oracle

修改 Oracle 相關設定後，需重啟 Oracle 才能生效。關鍵參數：

以環境變數或 `oracle/.env` 設定：

| 變數 | 預設值 | 說明 |
|------|--------|------|
| `AI_MODE` | `ambiguous` | `ambiguous` 只審模糊案例 / `always` 全部審查 / `off` 停用 |
| `AI_FAIL_POLICY` | `abort` | AI 失敗時模糊案例的處理：`abort` / `commit` |
| `AI_TIMEOUT_MS` | 60000 | Claude CLI 逾時 |
| `BATCH_WINDOW_MS` | 50 | 批次聚集視窗（自第一筆起算） |
| `MAX_BATCH` | 100 | 單批上限 |
| `ORACLE_ACCOUNT_INDEX` | 0 | Oracle 帳號（部署時需一致） |
| `CLAUDE_BIN` | 自動尋找 | Claude CLI 執行檔路徑 |

重啟後 Oracle 會依 `logs/oracle-checkpoint.json` 回補未完成的交易。

```bash
# 重啟 Oracle（不重啟鏈）
kill $(cat logs/oracle.pid) 2>/dev/null || true
node oracle/oracle.js > logs/oracle.log 2>&1 &
echo $! > logs/oracle.pid
echo "[OK] Oracle restarted (PID $(cat logs/oracle.pid))"
```

---

## 停止服務

```bash
kill $(cat logs/chainA.pid) $(cat logs/chainB.pid) $(cat logs/oracle.pid) 2>/dev/null || true
fuser -k 3000/tcp 2>/dev/null || true
```

---

## 專案結構

```
crosschain/
├── contracts/
│   └── BridgeNode.sol          # AO4C 核心合約（雙向對稱）
├── test/
│   ├── BridgeNode.test.js       # 合約測試
│   └── oracle.test.js           # Oracle / AI / 統計 / UI 防護測試
├── lib/
│   ├── chains.js                # 雙鏈設定單一事實來源（RPC URL、邏輯 chainId、build 路徑）
│   ├── rpc.js                   # RPC / 事件輪詢
│   ├── checkpoint.js            # Oracle 回補檢查點
│   ├── contractArtifact.js      # 讀取 build artifact + 建立 ethers Contract
│   ├── statsUtils.js            # Spearman 相關係數 / 排名 / Excel 表頭樣式
│   └── cliArgs.js               # `--key value` 參數解析
├── oracle/
│   ├── oracle.js               # 雙向 Oracle 中繼
│   ├── occExecutor.js          # OCC 批次管線（寫入 AI 判定日誌）
│   ├── conflictDetector.js     # 確定性衝突規則
│   ├── aiConflictAgent.js      # Claude Code CLI AI Agent
│   └── .env
├── ui/
│   ├── index.html              # Web UI（雙向交易）
│   ├── app.js
│   └── server.js               # Express + RPC 代理
├── scripts/
│   ├── deploy.js               # 部署腳本
│   ├── start-chains.sh
│   ├── start-ui.sh
│   ├── auto-stress-test.sh
│   ├── monitor.sh              # 啟動監控（清除舊 AI 日誌）
│   ├── monitor.js              # 即時監控（區塊鏈事件 + AI Agent 判定）
│   ├── run-tod-test.sh
│   ├── status.sh
│   └── check-env.sh
├── stress-test/
│   ├── sender.js               # 雙向併發壓測（隨機 gasPrice 模擬 TOD）
│   ├── report-generator.js     # Excel 報表（含 Gas 欄位）
│   ├── tod-test.js             # TOD 防護實驗
│   └── tod-report-generator.js # TOD Excel 報表
├── build/                      # 部署後合約 artifact
├── logs/
│   ├── chainA.log / chainB.log # Hardhat 節點 log
│   ├── oracle.log              # Oracle 執行 log
│   └── ai-decisions.jsonl      # AI Agent 判定記錄（每次監控啟動清除）
├── reports/                    # Excel 壓測報表
└── README.md
```

---

## 常見問題

**Q：Phase 3 遲遲沒有 COMMIT / ABORT？**
A：檢查 Oracle log（`logs/oracle.log`），確認 Claude Code CLI 是否正常回應。
執行 `claude --output-format json -p "test"` 驗證 CLI 可用。

**Q：監控看不到 `[AI▶ START]` / `[AI✔ DONE]` 訊息？**
A：預設只有規則無法判定的模糊案例（雙向等額對沖）才會呼叫 AI。
若要審查所有交易請設 `AI_MODE=always`。

**Q：Oracle log 出現 `AI agent unavailable` 或監控顯示 `[AI✘ ERROR]`？**
A：Claude Code CLI 回應逾時、失敗或格式無效，模糊案例依 `AI_FAIL_POLICY` 處理。

**Q：壓力測試出現大量 `failed`？**
A：通常是 Hardhat 本地鏈的 gas 或 nonce 問題。降低併發數：
`bash scripts/auto-stress-test.sh 60 3 0.001`

**Q：UI 顯示「合約尚未部署」？**
A：請先執行 `bash scripts/start-chains.sh`，確認 `build/` 目錄有 `BridgeNode.json`。

---
