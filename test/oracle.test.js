const { expect } = require("chai");
const OccExecutor = require("../oracle/occExecutor");
const { detectConflicts } = require("../oracle/conflictDetector");
const { parseResponse } = require("../oracle/aiConflictAgent");
const { spearman, getRanks } = require("../lib/statsUtils");
const { createApp } = require("../ui/server");

const tx = (id, over = {}) => ({
  requestId: id, sender: `0xS${id}`, recipient: `0xR${id}`, amount: 1n, seqNo: BigInt(over.seqNo ?? 0),
  readVersion: 0n, srcChainId: "1", targetChainId: "2", ...over,
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("condition timeout");
    await sleep(5);
  }
}

function fakeChains({ liquidity = 1000n, abortAll = false, failFirst = 0, defer = 0 } = {}) {
  const log = { decisions: [], released: [], calls: 0 };
  const make = () => ({
    async validateBatch(d) {
      if (failFirst-- > 0) throw new Error("rpc down");
      log.calls++;
      log.decisions.push(...d);
      return abortAll ? [] : d.filter(x => !x.hasConflict).map(x => x.requestId);
    },
    async releaseBatch(t) {
      if (defer-- > 0) return t.map(x => x.requestId);
      log.released.push(...t.map(x => x.requestId));
      return [];
    },
    async availableLiquidity() { return liquidity; },
  });
  return { chains: { 1: make(), 2: make() }, log };
}

const executor = (chains, over = {}) => new OccExecutor({ chains, batchWindowMs: 20, retryMs: 5, aiLog() {}, ...over });

describe("Conflict detector", function () {
  it("flags same-sender same-version orders and mirrored flows", function () {
    const { conflicts, ambiguous } = detectConflicts([
      tx("a", { sender: "0xX", recipient: "0xY" }),
      tx("b", { sender: "0xx" }),
      tx("c", { sender: "0xY", recipient: "0xX", srcChainId: "2", targetChainId: "1" }),
      tx("d"),
    ]);
    expect([...conflicts.keys()]).to.deep.equal(["b"]);
    expect([...ambiguous].sort()).to.deep.equal(["a", "c"]);
  });

  it("stays fast on large batches (linear)", function () {
    const batch = Array.from({ length: 100000 }, (_, i) => tx(String(i), { sender: "0xA", recipient: "0xB", readVersion: BigInt(i) }));
    const t0 = Date.now();
    detectConflicts(batch);
    expect(Date.now() - t0).to.be.below(2000);
  });
});

describe("OCC executor", function () {
  let occ;
  afterEach(() => occ && occ.stop());

  it("releases only orders the source chain actually committed", async function () {
    const { chains, log } = fakeChains({ abortAll: true });
    occ = executor(chains);
    occ.submit(tx("a"));
    await until(() => log.calls === 1 && occ.idle);
    expect(log.released).to.deep.equal([]);
  });

  it("is not starved by a continuous stream of submissions", async function () {
    const { chains, log } = fakeChains();
    occ = executor(chains, { batchWindowMs: 30 });
    let i = 0;
    const feeder = setInterval(() => occ.submit(tx(`s${i++}`)), 5);
    try {
      await until(() => log.released.length > 0, 1000);
    } finally {
      clearInterval(feeder);
    }
  });

  it("retries after RPC failures and deferred releases", async function () {
    const { chains, log } = fakeChains({ failFirst: 2, defer: 1 });
    occ = executor(chains);
    occ.submit(tx("a"));
    await until(() => log.released.length === 1);
    expect(log.released).to.deep.equal(["a"]);
  });

  it("aborts (refunds) when destination liquidity is insufficient", async function () {
    const { chains, log } = fakeChains({ liquidity: 1n });
    occ = executor(chains);
    occ.submit(tx("a", { seqNo: 0 }));
    occ.submit(tx("b", { seqNo: 1 }));
    await until(() => log.calls === 1 && occ.idle);
    expect(log.decisions.map(d => d.hasConflict)).to.deep.equal([false, true]);
  });

  const mirrored = () => [
    tx("a", { sender: "0xX", recipient: "0xY" }),
    tx("b", { sender: "0xY", recipient: "0xX", srcChainId: "2", targetChainId: "1" }),
    tx("c"),
  ];

  it("does not silently commit ambiguous orders when the AI fails", async function () {
    const { chains, log } = fakeChains();
    occ = executor(chains, { askAi: async () => { throw new Error("timeout"); } });
    mirrored().forEach(t => occ.submit(t));
    await until(() => log.decisions.length === 3);
    const byId = Object.fromEntries(log.decisions.map(d => [d.requestId, d.hasConflict]));
    expect(byId).to.deep.equal({ a: true, b: true, c: false });
  });

  it("does not block unrelated orders while the AI is thinking", async function () {
    const { chains, log } = fakeChains();
    let answer;
    occ = executor(chains, { askAi: () => new Promise(r => (answer = r)) });
    mirrored().forEach(t => occ.submit(t));
    await until(() => log.released.includes("c"));
    expect(log.decisions.map(d => d.requestId)).to.deep.equal(["c"]);
    answer(new Map([["b", "AI: circular"]]));
    await until(() => log.decisions.length === 3);
    expect(log.decisions.find(d => d.requestId === "b").hasConflict).to.equal(true);
  });
});

describe("AI response validation", function () {
  const candidates = [tx("a"), tx("b")];
  const wrap = inner => JSON.stringify({ result: JSON.stringify(inner) });

  it("accepts a complete answer", function () {
    const aborts = parseResponse(wrap({ commits: ["a"], aborts: [{ requestId: "b", note: "x".repeat(500) }] }), candidates);
    expect(aborts.get("b").length).to.equal(100);
  });

  for (const [name, payload] of [
    ["garbage", "not json"],
    ["omitted candidate", wrap({ commits: ["a"], aborts: [] })],
    ["unknown id", wrap({ commits: ["a", "b", "z"], aborts: [] })],
    ["CLI error", JSON.stringify({ is_error: true, result: "limit" })],
  ]) {
    it(`rejects ${name}`, function () {
      expect(() => parseResponse(payload, candidates)).to.throw();
    });
  }
});

describe("Statistics", function () {
  it("handles ties correctly", function () {
    expect(getRanks([5, 1, 5])).to.deep.equal([2.5, 1, 2.5]);
    expect(spearman([1, 2, 3, 4], [0, 0, 0, 0])).to.equal(0);
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).to.be.closeTo(1, 1e-12);
  });
});

describe("UI server hardening", function () {
  const http = require("http");
  let server, port;
  before(done => { server = createApp().listen(0, "127.0.0.1", () => { port = server.address().port; done(); }); });
  after(() => server.close());

  const call = (path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...headers } },
      res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(body);
  });
  const rpc = method => ({ body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });

  it("blocks dangerous RPC methods, including inside batches", async function () {
    expect(await call("/rpc/chainA", rpc("hardhat_setBalance"))).to.equal(403);
    expect(await call("/rpc/chainA", { body: JSON.stringify([{ method: "eth_accounts" }, { method: "evm_mine" }]) })).to.equal(403);
  });

  it("blocks foreign Host and Origin headers", async function () {
    expect(await call("/", { headers: { Host: "evil.example" } })).to.equal(403);
    expect(await call("/rpc/chainA", { ...rpc("eth_accounts"), headers: { Origin: "http://evil.example" } })).to.equal(403);
  });

  it("does not serve server source or traversal paths", async function () {
    expect(await call("/server.js")).to.equal(404);
    expect(await call("/build/../package.json")).to.equal(404);
    expect(await call("/")).to.equal(200);
  });
});
