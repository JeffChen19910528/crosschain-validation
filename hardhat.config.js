require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

module.exports = {
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris" },
  },
  networks: {
    // `hardhat node` 使用此設定：200 個測試帳號供壓力測試作為獨立 sender
    hardhat: { accounts: { count: 200 } },
    chainA: { url: "http://127.0.0.1:8545" },
    chainB: { url: "http://127.0.0.1:8546" },
  },
};
