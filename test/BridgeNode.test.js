const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const CHAIN_A_ID = 1001;
const CHAIN_B_ID = 1002;

describe("BridgeNode (AO4C)", function () {
  let nodeA, nodeB, owner, oracle, alice, bob, carol;

  beforeEach(async function () {
    [owner, oracle, alice, bob, carol] = await ethers.getSigners();

    const Factory = await ethers.getContractFactory("BridgeNode");
    nodeA = await Factory.deploy(CHAIN_A_ID, oracle.address);
    nodeB = await Factory.deploy(CHAIN_B_ID, oracle.address);
    await nodeA.waitForDeployment();
    await nodeB.waitForDeployment();

    await nodeA.setPeerNode(CHAIN_B_ID, await nodeB.getAddress());
    await nodeB.setPeerNode(CHAIN_A_ID, await nodeA.getAddress());

    await owner.sendTransaction({ to: await nodeA.getAddress(), value: ethers.parseEther("10") });
    await owner.sendTransaction({ to: await nodeB.getAddress(), value: ethers.parseEther("10") });
  });

  function findEvent(node, receipt, name) {
    return receipt.logs.map(l => node.interface.parseLog(l)).find(e => e && e.name === name);
  }

  async function commit(node, signer, amountEth, recipient, depositEth = amountEth) {
    const amount = ethers.parseEther(amountEth);
    const salt   = ethers.hexlify(ethers.randomBytes(32));
    const blinded = ethers.solidityPackedKeccak256(["uint256", "uint256"], [amount, salt]);
    const peer = node === nodeA ? CHAIN_B_ID : CHAIN_A_ID;
    const tx = await node.connect(signer).commitOrder(blinded, recipient, peer, { value: ethers.parseEther(depositEth) });
    const requestId = findEvent(node, await tx.wait(), "OrderCommitted").args.requestId;
    return { requestId, amount, salt };
  }

  async function commitAndReveal(node, signer, amountEth, recipient, depositEth) {
    const c = await commit(node, signer, amountEth, recipient, depositEth);
    const tx = await node.connect(signer).revealOrder(c.requestId, c.amount, c.salt);
    const e = findEvent(node, await tx.wait(), "OrderRevealed");
    return { ...c, seqNo: e.args.seqNo, readVersion: e.args.readVersion };
  }

  const ok = (id, note = "no conflict") => ({ requestId: id, hasConflict: false, note });

  describe("Phase 1+2: commit → reveal", function () {
    it("assigns strictly increasing seqNo in reveal order", async function () {
      const tx1 = await commitAndReveal(nodeA, alice, "0.01", bob.address);
      const tx2 = await commitAndReveal(nodeA, bob,   "0.02", alice.address);
      const tx3 = await commitAndReveal(nodeA, carol, "0.03", bob.address);
      expect([tx1.seqNo, tx2.seqNo, tx3.seqNo]).to.deep.equal([0n, 1n, 2n]);
    });

    it("rejects reveal with wrong amount/salt, wrong sender, and double reveal", async function () {
      const c = await commit(nodeA, alice, "0.01", bob.address);
      await expect(nodeA.connect(alice).revealOrder(c.requestId, ethers.parseEther("0.02"), c.salt))
        .to.be.revertedWith("Hash mismatch: invalid amount or salt");
      await expect(nodeA.connect(bob).revealOrder(c.requestId, c.amount, c.salt))
        .to.be.revertedWith("Not your request");
      await nodeA.connect(alice).revealOrder(c.requestId, c.amount, c.salt);
      await expect(nodeA.connect(alice).revealOrder(c.requestId, c.amount, c.salt))
        .to.be.revertedWith("Already revealed");
    });

    it("[security] rejects revealing more than was deposited", async function () {
      const c = await commit(nodeA, alice, "5", bob.address, "0.000000000000000001");
      await expect(nodeA.connect(alice).revealOrder(c.requestId, c.amount, c.salt))
        .to.be.revertedWith("Amount exceeds deposit");
    });

    it("refunds the excess deposit used to hide the amount", async function () {
      const c = await commit(nodeA, alice, "0.01", bob.address, "1");
      await expect(nodeA.connect(alice).revealOrder(c.requestId, c.amount, c.salt))
        .to.changeEtherBalance(alice, ethers.parseEther("0.99"));
      expect(await nodeA.totalEscrowed()).to.equal(c.amount);
    });

    it("allows identical commits from the same sender in one block", async function () {
      await network.provider.send("evm_setAutomine", [false]);
      try {
        const nonce = await alice.getNonce();
        const send = n => nodeA.connect(alice).commitOrder(ethers.id("h"), bob.address, CHAIN_B_ID, { value: 5n, nonce: n, gasLimit: 400000 });
        const t1 = await send(nonce), t2 = await send(nonce + 1);
        await network.provider.send("evm_mine");
        expect((await t1.wait()).status).to.equal(1);
        expect((await t2.wait()).status).to.equal(1);
      } finally {
        await network.provider.send("evm_setAutomine", [true]);
      }
    });
  });

  describe("Phase 3: settlement", function () {
    it("commits and increments versions when the oracle reports no conflict", async function () {
      const t = await commitAndReveal(nodeA, alice, "0.01", bob.address);
      await expect(nodeA.connect(oracle).validateAndExecute(t.requestId, false, "no conflict"))
        .to.emit(nodeA, "OrderExecuted");
      expect(await nodeA.globalVersion()).to.equal(1n);
      expect(await nodeA.senderVersion(alice.address)).to.equal(1n);
      expect((await nodeA.getRecord(t.requestId)).executed).to.equal(true);
    });

    it("aborts and refunds the sender on conflict", async function () {
      const t = await commitAndReveal(nodeA, alice, "0.01", bob.address);
      await expect(nodeA.connect(oracle).validateAndExecute(t.requestId, true, "double spend"))
        .to.changeEtherBalance(alice, t.amount);
      expect((await nodeA.getRecord(t.requestId)).aborted).to.equal(true);
    });

    it("aborts the later order of the same sender in one version window (OCC)", async function () {
      const t1 = await commitAndReveal(nodeA, alice, "0.01", bob.address);
      const t2 = await commitAndReveal(nodeA, alice, "0.01", carol.address);
      await nodeA.connect(oracle).validateBatch([ok(t1.requestId), ok(t2.requestId)]);
      expect((await nodeA.getRecord(t1.requestId)).executed).to.equal(true);
      expect((await nodeA.getRecord(t2.requestId)).aborted).to.equal(true);
    });

    it("does not abort independent senders that share a commit window", async function () {
      const list = [];
      for (const s of [alice, bob, carol]) list.push(await commitAndReveal(nodeA, s, "0.01", owner.address));
      await nodeA.connect(oracle).validateBatch(list.map(t => ok(t.requestId)));
      for (const t of list) expect((await nodeA.getRecord(t.requestId)).executed).to.equal(true);
    });

    it("validateBatch is idempotent and skips unknown entries", async function () {
      const t = await commitAndReveal(nodeA, alice, "0.01", bob.address);
      const batch = [ok(t.requestId), ok(ethers.id("unknown")), ok(t.requestId)];
      await nodeA.connect(oracle).validateBatch(batch);
      await nodeA.connect(oracle).validateBatch(batch);
      expect(await nodeA.globalVersion()).to.equal(1n);
    });

    it("restricts settlement and transfers to the oracle", async function () {
      await expect(nodeA.connect(alice).validateBatch([])).to.be.revertedWith("Not oracle");
      await expect(nodeA.connect(alice).executeTransferBatch([])).to.be.revertedWith("Not oracle");
      await expect(nodeA.connect(alice).setOracle(alice.address)).to.be.revertedWith("Not owner");
    });
  });

  describe("Fund safety", function () {
    it("lets the sender reclaim an unsettled order only after the delay", async function () {
      const c = await commit(nodeA, alice, "1", bob.address);
      await expect(nodeA.connect(alice).refundExpired(c.requestId)).to.be.revertedWith("Not expired");
      await network.provider.send("evm_increaseTime", [3601]);
      await expect(nodeA.connect(bob).refundExpired(c.requestId)).to.be.revertedWith("Not your request");
      await expect(nodeA.connect(alice).refundExpired(c.requestId)).to.changeEtherBalance(alice, c.amount);
      await expect(nodeA.connect(alice).refundExpired(c.requestId)).to.be.revertedWith("Already settled");
    });

    it("queues payouts for recipients that reject ETH, without blocking the batch", async function () {
      // 部署一個沒有 receive() 的合約作為收款方（BridgeNode 之外的拒收合約）
      const initCode = "0x6005600c60003960056000f360006000fd"; // runtime: revert(0,0)
      const rc = await (await owner.sendTransaction({ data: initCode })).wait();
      const rejector = rc.contractAddress;
      const amount = ethers.parseEther("0.5");
      await nodeB.connect(oracle).executeTransferBatch([
        { requestId: ethers.id("r1"), recipient: rejector, amount, srcChainId: CHAIN_A_ID },
        { requestId: ethers.id("r2"), recipient: bob.address, amount, srcChainId: CHAIN_A_ID },
      ]);
      expect(await nodeB.pendingWithdrawals(rejector)).to.equal(amount);
      expect(await nodeB.isReleased(CHAIN_A_ID, ethers.id("r2"))).to.equal(true);
      expect(await nodeB.availableLiquidity()).to.equal(ethers.parseEther("9"));
    });

    it("never pays cross-chain transfers out of other users' escrow", async function () {
      await commit(nodeB, alice, "5", bob.address);
      const t = { requestId: ethers.id("big"), recipient: carol.address, amount: ethers.parseEther("12"), srcChainId: CHAIN_A_ID };
      await expect(nodeB.connect(oracle).executeTransfer(t.requestId, t.recipient, t.amount, t.srcChainId))
        .to.be.revertedWith("Insufficient bridge funds");
      await expect(nodeB.connect(oracle).executeTransferBatch([t])).to.emit(nodeB, "TransferDeferred");
      expect(await nodeB.isReleased(CHAIN_A_ID, t.requestId)).to.equal(false);
    });

    it("releases a transfer exactly once and rejects unknown source chains", async function () {
      const amount = ethers.parseEther("0.01");
      const id = ethers.id("x");
      await expect(nodeB.connect(oracle).executeTransfer(id, bob.address, amount, CHAIN_A_ID))
        .to.changeEtherBalance(bob, amount);
      await expect(nodeB.connect(oracle).executeTransfer(id, bob.address, amount, CHAIN_A_ID))
        .to.be.revertedWith("Already processed");
      await expect(nodeB.connect(oracle).executeTransferBatch([{ requestId: id, recipient: bob.address, amount, srcChainId: CHAIN_A_ID }]))
        .to.changeEtherBalance(bob, 0n);
      await expect(nodeB.connect(oracle).executeTransfer(id, bob.address, amount, 9999))
        .to.be.revertedWith("Unknown source chain");
    });
  });
});
