// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * BridgeNode — AO4C（AI-Augmented Optimistic Cross-Chain Concurrency Control）
 *
 * 雙向對稱跨鏈合約，兩條鏈各部署一份。
 *
 * 機制：
 *  - 排序：seqNo 於 reveal 時依 EVM 執行序遞增賦予（仍受出塊者排序影響，見 README「已知限制」）
 *  - Front-Running：Commit-Reveal；押金可高於實際金額以隱藏金額，reveal 時退還差額
 *  - 雙花：每個 sender 獨立的 OCC version + 每筆請求只能結算 / 放款一次
 *  - 資金安全：使用者押金與橋接流動性分開記帳，逾時可自行取回
 *
 * 三階段 OCC 流程：
 *  Phase 1 commitOrder()                    → Order Commitment
 *  Phase 2 revealOrder()                    → Reveal + 排序序號
 *  Phase 3 validateAndExecute()/validateBatch() → 結算（來源鏈）
 *          executeTransfer()/executeTransferBatch() → 放款（目標鏈）
 */
contract BridgeNode {

    // ─── 常數 ────────────────────────────────────────────────────

    /// 超過此時間仍未結算，使用者可自行取回押金
    uint256 public constant REFUND_DELAY = 1 hours;

    /// 主動推送 ETH 時給收款方的 gas 上限；失敗則改記入 pendingWithdrawals
    uint256 private constant PUSH_GAS = 30_000;
    /// 推送前必須保留的 gas，避免因 gas 估算過低而讓推送「假性失敗」
    uint256 private constant PUSH_GAS_RESERVE = 80_000;

    // ─── 狀態變數 ────────────────────────────────────────────────

    address public immutable owner;
    address public oracle;
    uint256 public immutable thisChainId;

    /// 本鏈累計成功結算次數（統計 / 稽核用）
    uint256 public globalVersion;

    /// 排序序號計數器
    uint256 public nextSeqNo;

    /// OCC 版本：以 sender 為衝突單位，無關的交易不會互相 abort
    mapping(address => uint256) public senderVersion;

    /// requestId 唯一性
    mapping(address => uint256) public senderNonce;

    /// peer chain 合約地址 mapping：chainId => BridgeNode address
    mapping(uint256 => address) public peerNodes;

    /// 本鏈發起的交易記錄
    mapping(bytes32 => CommitRecord) private commitRecords;

    /// 目標鏈放款紀錄：keccak256(srcChainId, requestId) => 已放款
    mapping(bytes32 => bool) private releasedTransfers;

    /// 尚未結算的使用者押金總額（不可被跨鏈放款動用）
    uint256 public totalEscrowed;

    /// 推送失敗、等待收款方領取的金額
    mapping(address => uint256) public pendingWithdrawals;
    uint256 public totalPendingWithdrawals;

    uint256 private lock = 1;

    // ─── 資料結構 ────────────────────────────────────────────────

    struct CommitRecord {
        address sender;
        uint64  committedAt;
        bool    revealed;
        bool    executed;
        bool    aborted;
        bytes32 blindedAmount;   // keccak256(abi.encodePacked(amount, salt))
        address recipient;
        uint256 targetChainId;
        uint256 blockNumber;
        uint256 seqNo;           // reveal 時賦予
        uint256 readVersion;     // commit 時的 senderVersion（OCC read-set stamp）
        uint256 deposit;         // commit 時實際存入的金額
        uint256 amount;          // reveal 後填入，<= deposit
    }

    struct Decision {
        bytes32 requestId;
        bool    hasConflict;
        string  note;
    }

    struct Transfer {
        bytes32 requestId;
        address recipient;
        uint256 amount;
        uint256 srcChainId;
    }

    // ─── 事件 ────────────────────────────────────────────────────

    event OrderCommitted(
        bytes32 indexed requestId,
        address indexed sender,
        bytes32 blindedAmount,
        address recipient,
        uint256 targetChainId,
        uint256 blockNumber,
        uint256 readVersion
    );

    event OrderRevealed(
        bytes32 indexed requestId,
        address indexed sender,
        uint256 amount,
        address recipient,
        uint256 targetChainId,
        uint256 seqNo,
        uint256 readVersion
    );

    /// sender == address(0) 代表目標鏈放款
    event OrderExecuted(
        bytes32 indexed requestId,
        address indexed sender,
        address indexed recipient,
        uint256 amount,
        uint256 seqNo,
        uint256 newGlobalVersion,
        string  conflictNote
    );

    event OrderAborted(
        bytes32 indexed requestId,
        address indexed sender,
        uint256 amount,
        uint256 seqNo,
        string  reason
    );

    /// 目標鏈流動性不足，本筆尚未放款，Oracle 需稍後重試
    event TransferDeferred(bytes32 indexed requestId, uint256 srcChainId, uint256 amount);
    event PayoutQueued(address indexed account, uint256 amount);
    event Withdrawal(address indexed account, address indexed to, uint256 amount);
    event OracleChanged(address indexed oldOracle, address indexed newOracle);
    event PeerNodeSet(uint256 indexed chainId, address nodeAddress);

    // ─── Modifier ────────────────────────────────────────────────

    modifier onlyOwner() {
        require(msg.sender == owner, "Not owner");
        _;
    }

    modifier onlyOracle() {
        require(msg.sender == oracle, "Not oracle");
        _;
    }

    modifier nonReentrant() {
        require(lock == 1, "Reentrancy");
        lock = 2;
        _;
        lock = 1;
    }

    // ─── Constructor ─────────────────────────────────────────────

    constructor(uint256 _chainId, address initialOracle) {
        require(initialOracle != address(0), "Invalid oracle");
        owner       = msg.sender;
        oracle      = initialOracle;
        thisChainId = _chainId;
    }

    // ─── 管理函數 ────────────────────────────────────────────────

    function setPeerNode(uint256 chainId, address nodeAddress) external onlyOwner {
        require(chainId != thisChainId, "Cannot peer with self");
        peerNodes[chainId] = nodeAddress;
        emit PeerNodeSet(chainId, nodeAddress);
    }

    function setOracle(address newOracle) external onlyOwner {
        require(newOracle != address(0), "Invalid oracle");
        emit OracleChanged(oracle, newOracle);
        oracle = newOracle;
    }

    // ─── Phase 1：Order Commitment ───────────────────────────────

    /**
     * @param blindedAmount  keccak256(abi.encodePacked(amount, salt))，amount <= msg.value
     * @param recipient      目標鏈的接收地址
     * @param targetChainId  目標鏈的 chainId
     */
    function commitOrder(
        bytes32 blindedAmount,
        address recipient,
        uint256 targetChainId
    ) external payable nonReentrant {
        require(msg.value > 0,                          "Amount must be > 0");
        require(recipient != address(0),                "Invalid recipient");
        require(targetChainId != thisChainId,           "Cannot bridge to self");
        require(peerNodes[targetChainId] != address(0), "Unknown target chain");

        uint256 readVersion = senderVersion[msg.sender];

        bytes32 requestId = keccak256(abi.encode(
            address(this), thisChainId, msg.sender, senderNonce[msg.sender]++
        ));

        CommitRecord storage rec = commitRecords[requestId];
        rec.sender        = msg.sender;
        rec.committedAt   = uint64(block.timestamp);
        rec.blindedAmount = blindedAmount;
        rec.recipient     = recipient;
        rec.targetChainId = targetChainId;
        rec.blockNumber   = block.number;
        rec.readVersion   = readVersion;
        rec.deposit       = msg.value;

        totalEscrowed += msg.value;

        emit OrderCommitted(
            requestId, msg.sender, blindedAmount,
            recipient, targetChainId, block.number, readVersion
        );
    }

    // ─── Phase 2：Reveal & Ordering ──────────────────────────────

    function revealOrder(
        bytes32 requestId,
        uint256 amount,
        uint256 salt
    ) external nonReentrant {
        CommitRecord storage rec = commitRecords[requestId];
        require(rec.sender != address(0),  "Request not found");
        require(rec.sender == msg.sender,  "Not your request");
        require(!rec.revealed,             "Already revealed");
        require(!rec.aborted,              "Already aborted");
        require(
            keccak256(abi.encodePacked(amount, salt)) == rec.blindedAmount,
            "Hash mismatch: invalid amount or salt"
        );
        require(amount > 0 && amount <= rec.deposit, "Amount exceeds deposit");

        rec.amount   = amount;
        rec.revealed = true;
        rec.seqNo    = nextSeqNo++;

        emit OrderRevealed(
            requestId, msg.sender, amount,
            rec.recipient, rec.targetChainId,
            rec.seqNo, rec.readVersion
        );

        uint256 excess = rec.deposit - amount;
        if (excess > 0) {
            totalEscrowed -= excess;
            _pay(msg.sender, excess);
        }
    }

    // ─── Phase 3：Validate & Execute（來源鏈） ────────────────────

    function validateAndExecute(
        bytes32 requestId,
        bool    hasConflict,
        string  calldata note
    ) external onlyOracle nonReentrant {
        CommitRecord storage rec = commitRecords[requestId];
        require(rec.sender != address(0), "Request not found");
        require(rec.revealed,             "Not yet revealed");
        require(!rec.executed,            "Already executed");
        require(!rec.aborted,             "Already aborted");
        _settle(requestId, rec, hasConflict, note);
    }

    /// 批次結算。不可結算的項目（不存在 / 未 reveal / 已結算）直接略過，因此可安全重送。
    /// 陣列順序即結算順序。
    function validateBatch(Decision[] calldata decisions) external onlyOracle nonReentrant {
        for (uint256 i; i < decisions.length; ++i) {
            Decision calldata d = decisions[i];
            CommitRecord storage rec = commitRecords[d.requestId];
            if (!rec.revealed || rec.executed || rec.aborted) continue;
            _settle(d.requestId, rec, d.hasConflict, d.note);
        }
    }

    /// 逾時未結算（含未 reveal、Oracle 停擺）時，使用者自行取回押金
    function refundExpired(bytes32 requestId) external nonReentrant {
        CommitRecord storage rec = commitRecords[requestId];
        require(rec.sender == msg.sender,         "Not your request");
        require(!rec.executed && !rec.aborted,    "Already settled");
        require(block.timestamp >= rec.committedAt + REFUND_DELAY, "Not expired");
        _abort(requestId, rec, "Expired: refunded by sender");
    }

    // ─── Phase 3：放款（目標鏈） ──────────────────────────────────

    function executeTransfer(
        bytes32 requestId,
        address recipient,
        uint256 amount,
        uint256 srcChainId
    ) external onlyOracle nonReentrant {
        bytes32 key = _checkTransfer(requestId, recipient, amount, srcChainId);
        require(!releasedTransfers[key], "Already processed");
        require(availableLiquidity() >= amount, "Insufficient bridge funds");
        _release(key, requestId, recipient, amount);
    }

    /// 批次放款。已放款項目略過；流動性不足的項目發出 TransferDeferred。
    function executeTransferBatch(Transfer[] calldata transfers) external onlyOracle nonReentrant {
        for (uint256 i; i < transfers.length; ++i) {
            Transfer calldata t = transfers[i];
            bytes32 key = _checkTransfer(t.requestId, t.recipient, t.amount, t.srcChainId);
            if (releasedTransfers[key]) continue;
            if (availableLiquidity() < t.amount) {
                emit TransferDeferred(t.requestId, t.srcChainId, t.amount);
                continue;
            }
            _release(key, t.requestId, t.recipient, t.amount);
        }
    }

    /// 領取推送失敗的款項；收款方若無法接收 ETH 可指定其他地址
    function withdrawTo(address payable to) external nonReentrant {
        require(to != address(0), "Invalid recipient");
        uint256 value = pendingWithdrawals[msg.sender];
        require(value > 0, "Nothing to withdraw");
        pendingWithdrawals[msg.sender] = 0;
        totalPendingWithdrawals -= value;
        emit Withdrawal(msg.sender, to, value);
        (bool ok, ) = to.call{value: value}("");
        require(ok, "Withdraw failed");
    }

    // ─── 內部函數 ────────────────────────────────────────────────

    function _settle(
        bytes32 requestId,
        CommitRecord storage rec,
        bool hasConflict,
        string calldata note
    ) private {
        if (hasConflict) {
            _abort(requestId, rec, note);
            return;
        }
        address sender = rec.sender;
        // EVM 最後防線：同一 sender 在 commit 之後已有其他交易成功結算
        if (senderVersion[sender] != rec.readVersion) {
            _abort(requestId, rec, "Version conflict: concurrent commit detected");
            return;
        }
        rec.executed = true;
        senderVersion[sender] = rec.readVersion + 1;
        totalEscrowed -= rec.amount;   // 押金轉為橋接流動性
        uint256 version = ++globalVersion;
        emit OrderExecuted(
            requestId, sender, rec.recipient,
            rec.amount, rec.seqNo, version, note
        );
    }

    function _abort(
        bytes32 requestId,
        CommitRecord storage rec,
        string memory reason
    ) private {
        rec.aborted = true;
        uint256 value = rec.revealed ? rec.amount : rec.deposit;
        totalEscrowed -= value;
        emit OrderAborted(requestId, rec.sender, value, rec.seqNo, reason);
        _pay(rec.sender, value);
    }

    function _checkTransfer(
        bytes32 requestId,
        address recipient,
        uint256 amount,
        uint256 srcChainId
    ) private view returns (bytes32) {
        require(peerNodes[srcChainId] != address(0), "Unknown source chain");
        require(recipient != address(0),             "Invalid recipient");
        require(amount > 0,                          "Amount must be > 0");
        return keccak256(abi.encode(srcChainId, requestId));
    }

    function _release(bytes32 key, bytes32 requestId, address recipient, uint256 amount) private {
        releasedTransfers[key] = true;
        emit OrderExecuted(
            requestId, address(0), recipient,
            amount, 0, globalVersion, "transfer from peer chain"
        );
        _pay(recipient, amount);
    }

    /// 推送 ETH；收款方拒收或耗用過多 gas 時改記帳，絕不讓單一收款方卡住結算
    function _pay(address to, uint256 value) private {
        require(gasleft() >= PUSH_GAS_RESERVE, "Insufficient gas");
        bool ok;
        // 不複製 returndata，避免 returndata bomb
        assembly {
            ok := call(PUSH_GAS, to, value, 0, 0, 0, 0)
        }
        if (!ok) {
            pendingWithdrawals[to] += value;
            totalPendingWithdrawals += value;
            emit PayoutQueued(to, value);
        }
    }

    // ─── 工具函數 ────────────────────────────────────────────────

    function getRecord(bytes32 requestId) external view returns (CommitRecord memory) {
        return commitRecords[requestId];
    }

    function isReleased(uint256 srcChainId, bytes32 requestId) external view returns (bool) {
        return releasedTransfers[keccak256(abi.encode(srcChainId, requestId))];
    }

    /// 可用於跨鏈放款的流動性（扣除使用者押金與待領款項）
    function availableLiquidity() public view returns (uint256) {
        return address(this).balance - totalEscrowed - totalPendingWithdrawals;
    }

    function getBalance() external view returns (uint256) {
        return address(this).balance;
    }

    function deposit() external payable {}

    receive() external payable {}
}
