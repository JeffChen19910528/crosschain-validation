/**
 * lib/contractArtifact.js — 讀取 Hardhat 部署後的 build artifact
 */
const fs = require("fs");
const { ethers } = require("ethers");

function loadArtifact(buildPath) {
  const artifact = JSON.parse(fs.readFileSync(buildPath, "utf8"));
  const networkIds = Object.keys(artifact.networks);
  if (!networkIds.length) throw new Error(`No deployed network in ${buildPath}`);
  const address = artifact.networks[networkIds[networkIds.length - 1]].address;
  return { abi: artifact.abi, bytecode: artifact.bytecode, address };
}

function loadContract(provider, buildPath) {
  const { abi, address } = loadArtifact(buildPath);
  return { contract: new ethers.Contract(address, abi, provider), address, abi };
}

module.exports = { loadArtifact, loadContract };
