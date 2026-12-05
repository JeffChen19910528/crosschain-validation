const express = require("express");
const path    = require("path");
const http    = require("http");
const { CHAINS, ROOT } = require("../lib/chains");

const HOST = "127.0.0.1"; // 代理背後是解鎖帳號的節點，只允許本機存取
const PORT = Number(process.env.UI_PORT || 3000);

// UI 實際需要的方法；其餘（hardhat_*, evm_*, debug_* ...）一律拒絕
const ALLOWED_METHODS = new Set([
  "eth_accounts", "eth_blockNumber", "eth_call", "eth_chainId", "eth_estimateGas",
  "eth_gasPrice", "eth_getBalance", "eth_getBlockByNumber", "eth_getTransactionByHash",
  "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_maxPriorityFeePerGas",
  "eth_sendTransaction", "net_version",
]);
const MAX_RPC_BATCH = 20;

function rpcProxy(rpcUrl) {
  return (req, res) => {
    const calls = Array.isArray(req.body) ? req.body : [req.body];
    if (!calls.length || calls.length > MAX_RPC_BATCH) return res.status(400).json({ error: "Invalid batch size" });
    if (!calls.every(c => c && typeof c.method === "string" && ALLOWED_METHODS.has(c.method))) {
      return res.status(403).json({ error: "RPC method not allowed" });
    }
    const body = JSON.stringify(req.body);
    const proxyReq = http.request(rpcUrl, {
      method: "POST", timeout: 15000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, proxyRes => {
      res.status(proxyRes.statusCode).set("Content-Type", "application/json");
      proxyRes.pipe(res);
    });
    proxyReq.on("timeout", () => proxyReq.destroy(new Error("timeout")));
    proxyReq.on("error", err => {
      console.error("[UI] RPC proxy error:", err.message);
      if (!res.headersSent) res.status(502).json({ error: "RPC unavailable" });
    });
    proxyReq.end(body);
  };
}

function createApp() {
  const app = express();
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    // 阻擋 DNS rebinding 與跨站請求
    const host = String(req.headers.host || "").replace(/:\d+$/, "").toLowerCase();
    if (!["localhost", "127.0.0.1"].includes(host)) return res.status(403).send("Forbidden host");
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return res.status(403).send("Forbidden origin");
    res.set({
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });

  // 只公開明確列出的檔案
  const files = {
    "/":              path.join(__dirname, "index.html"),
    "/index.html":    path.join(__dirname, "index.html"),
    "/app.js":        path.join(__dirname, "app.js"),
    "/ethers.js":     path.join(ROOT, "node_modules/ethers/dist/ethers.umd.min.js"),
    "/build/chainA/BridgeNode.json": CHAINS.A.buildPath,
    "/build/chainB/BridgeNode.json": CHAINS.B.buildPath,
  };
  for (const [route, file] of Object.entries(files)) {
    app.get(route, (req, res) => res.sendFile(file, err => { if (err && !res.headersSent) res.status(404).send("Not found"); }));
  }

  app.get("/api/chains", (req, res) => {
    res.json({ A: { chainId: CHAINS.A.chainId }, B: { chainId: CHAINS.B.chainId } });
  });

  const json = express.json({ limit: "32kb" });
  app.post("/rpc/chainA", json, rpcProxy(CHAINS.A.rpcUrl));
  app.post("/rpc/chainB", json, rpcProxy(CHAINS.B.rpcUrl));

  // 不回傳堆疊或內部路徑
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: "Bad request" }));
  return app;
}

if (require.main === module) {
  createApp().listen(PORT, HOST, () => {
    console.log(`[UI] Server running at http://localhost:${PORT} (loopback only)`);
    console.log("[UI] RPC proxy: /rpc/chainA → :8545 | /rpc/chainB → :8546");
  });
}

module.exports = { createApp };
