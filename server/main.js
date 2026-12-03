#!/usr/bin/env node
// Starts a Provyn node. Config comes from the environment:
//   PROVYN_PORT (8820)  PROVYN_HOST (127.0.0.1)  PROVYN_DATA (./data)  PROVYN_HOME (node key dir, default PROVYN_DATA)
//   PROVYN_RPC          primary RPC (Elysium mainnet)
//   PROVYN_RPC_VERIFY   RPC the validator replays reads on; set it to an independent provider
//   PROVYN_FEE_PCT (10) node's share of a paid call to a seller's agent
//   PROVYN_RUNNER       docker | process (process = no isolation, localhost only) | none (default: no scripts)
//   PROVYN_VAULT, PROVYN_VAULT_FROM   vault contract whose Deposit events credit balances
//   PROVYN_TRY=1        enable /v1/try, paid by the account in PROVYN_TRY_ACCOUNT (default: the node's own try account)
import { join } from "node:path";
import { createApp } from "./app.js";
import { openLedger } from "./ledger.js";
import { nodeKey } from "../src/receipt.js";
import { rpcClient, CHAIN, STABLE } from "../src/chain.js";
import { dockerRunner, processRunner } from "./runner.js";
import { watchDeposits } from "./deposits.js";

const env = process.env;
const port = Number(env.PROVYN_PORT || 8820), host = env.PROVYN_HOST || "127.0.0.1";
const data = env.PROVYN_DATA || "./data";
const key = nodeKey(env.PROVYN_HOME || data);
const ledger = openLedger(join(data, "ledger.db"));
const rpc = rpcClient(env.PROVYN_RPC || CHAIN.rpc), verifyRpc = rpcClient(env.PROVYN_RPC_VERIFY || env.PROVYN_RPC || CHAIN.rpc);
const log = (s) => console.log(new Date().toISOString(), s);

let runner = null;
if (env.PROVYN_RUNNER === "docker") runner = dockerRunner({ images: { node: "node:22-slim", python: "python:3.12-slim" } });
else if (env.PROVYN_RUNNER === "process") {
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("the process runner has no isolation: it only runs on localhost");
  runner = processRunner({ workers: ["node", "python"] });
}

const deposit = env.PROVYN_VAULT ? { chainId: CHAIN.id, vault: env.PROVYN_VAULT, token: STABLE.address } : null;
if (deposit) watchDeposits({ ledger, rpc: rpc.url, vault: deposit.vault, from: Number(env.PROVYN_VAULT_FROM || 0), log }).start();

const tryAccount = env.PROVYN_TRY === "1" ? (env.PROVYN_TRY_ACCOUNT || "try:" + key.id) : null;
if (tryAccount) ledger.ensure(tryAccount, "");

const app = createApp({ ledger, key, rpc, verifyRpc, runner, deposit, tryAccount, feePct: Number(env.PROVYN_FEE_PCT || 10),
  tryPerHour: Number(env.PROVYN_TRY_PER_HOUR || 30), tryPerIp: Number(env.PROVYN_TRY_PER_IP || 4), trustProxy: env.PROVYN_TRUST_PROXY === "1", web: env.PROVYN_WEB === "0" ? null : (env.PROVYN_WEB || new URL("../web", import.meta.url).pathname), log });
app.listen(port, host, () => log(`provyn node ${key.id} on http://${host}:${port}  rpc ${rpc.host}  verifier ${verifyRpc.host}${runner ? "  scripts " + runner.kind : ""}${tryAccount ? "  try " + tryAccount : ""}`));
