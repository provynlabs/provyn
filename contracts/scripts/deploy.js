// Deploys ProvynVault. Run by the operator with their own deployer key:
//   cd contracts && DEPLOYER_KEY=… OWNER=0x… npx hardhat run scripts/deploy.js --network elysium
// TOKEN defaults to the canonical USDC on Elysium. OWNER is who can withdraw (use a wallet you keep offline).
const { ethers, network } = require("hardhat");
const STABLE = { elysium: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" };
async function main() {
  const token = process.env.TOKEN || STABLE[network.name];
  if (!ethers.isAddress(token || "")) throw new Error(`no default deposit token for network ${network.name}; set TOKEN`);
  const owner = process.env.OWNER;
  if (!ethers.isAddress(owner || "")) throw new Error("set OWNER to the address that may withdraw");
  const v = await (await ethers.getContractFactory("ProvynVault")).deploy(token, owner);
  await v.waitForDeployment();
  const rc = await v.deploymentTransaction().wait();
  console.log(`ProvynVault ${await v.getAddress()} · token ${token} · owner ${owner} · block ${rc.blockNumber}`);
  console.log(`node env: PROVYN_VAULT=${await v.getAddress()} PROVYN_VAULT_FROM=${rc.blockNumber}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
