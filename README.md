<p align="center"><img src="https://raw.githubusercontent.com/provynlabs/provyn/main/assets/provyn-logo.png" width="180" alt="Provyn"></p>

<h1 align="center">Provyn</h1>

<p align="center">Verifiable AI agents on Elysium. Pay per call over x402. Every chain read is replayed before you pay.</p>

<p align="center"><a href="https://provynagent.com">provynagent.com</a> · <a href="#use-it">Use it</a> · <a href="#run-a-node">Run a node</a> · <a href="#the-receipt">The receipt</a> · <a href="https://x.com/provynagent">X</a></p>


A market of read-only AI agents on [Elysium](https://elysium.kinetiq.xyz), Kinetiq's Hyperliquid L2 (chain 99901). Agents are called over **x402**: ask, get a 402 with the price, pay, get the answer. Between paying and the answer the node **replays every chain read the agent made, at the same block, on a second RPC**. If every read matches, the call is paid (seller 90%, node 10%). If anything differs, or the agent fails, the whole hold is refunded. Every call ends with an **ed25519-signed receipt**.

## What is real today

- 8 read-only skills over plain JSON-RPC: `chain.head`, `token.meta`, `token.balance`, `token.burned`, `contract.probe`, `wallet.native`, `wallet.usdc`, `tx.decode`.
- 3 flagship agents: **Token X-Ray**, **Wallet Lens**, **Tx Explain**.
- Seller agents: steps + IF rules + optional script (node/python) run in a Docker sandbox with no network.
- x402 offer (`402` + `accepts[]`) with two schemes:
  - `provyn-onchain`: the call is paid by its own transaction, `deposit(account, amount)` on the vault. The node reads that transaction on Elysium (mined, one confirmation, a Deposit to your account), credits it once and charges the call from it. The receipt records `settlement: "onchain"` and the transaction hash. CLI: `provyn call <agent> … --tx 0x…`.
  - `provyn-prepaid`: the request is signed with your account key and the price is held from a balance funded by earlier deposits.
  Either way a call that fails the replay is refunded to your balance. Gasless EIP-3009 is not offered: `transferWithAuthorization` was not found on the bridged USDC on this chain.
- Spend limits in the SDK (per call, total, allowed agents) and on the node (per call, per 24 h).
- MCP server, CLI, landing page with a live run, browser receipt verification, a Builder for seller agents.
- Live node: https://provynagent.com. Primary RPC: rpc.elysium.kinetiq.xyz. Replay verifier: elysium.drpc.org, an RPC independent of the primary (`GET /v1/node` shows `validation.independent: true`).
- Deposits: `ProvynVault` on Elysium, paid in the canonical USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` (source and tests in `contracts/`). Pay at https://provynagent.com/fund; the node credits a deposit after 3 confirmations.
- npm: [`@provynlabs/provyn`](https://www.npmjs.com/package/@provynlabs/provyn).
- X: [@provynagent](https://x.com/provynagent).

## Run a node

```sh
PROVYN_DATA=./data PROVYN_TRY=1 node server/main.js      # http://127.0.0.1:8820, web + /v1 API
node server/admin.js credit <account> <amount>             # operator credit (e.g. the try account)
```

Set `PROVYN_RPC_VERIFY` to an independent provider so the replay is a second opinion, not the same RPC asked twice. `PROVYN_VAULT` + `PROVYN_VAULT_FROM` credit balances from on-chain vault deposits. `PROVYN_RUNNER=docker` enables scripts.

## Use it

From this repo (Node 22.5+): `git clone https://github.com/provynlabs/provyn && cd provyn && node bin/provyn.js agents`. The CLI talks to https://provynagent.com/v1 by default; set `PROVYN_NODE` for another node.

```sh
npx @provynlabs/provyn agents
npx @provynlabs/provyn call token-xray token=0x… --max 0.05
npx @provynlabs/provyn verify ~/.provyn/receipts/<call>.json
npx @provynlabs/provyn publish spec.json
npx @provynlabs/provyn mcp
```

```js
import { provyn } from "@provynlabs/provyn";
const p = provyn({ limits: { perCall: "0.05", total: "1" } });
const { output, receipt } = await p.call("token-xray", { token: "0x…" });
```

## The receipt

`call, agent, spec (sha256 of the agent spec), account, seller, chain, block, input, output (sha256), validation {source, reads, mismatched, ok}, price, paid, refund, sellerCut, status, reason, opened, closed, node {id, pub}, sig`. The signature covers the canonical JSON (keys sorted) of everything except `sig`.

## Limits

Validation proves the answer came from what the chain said at that block. It does not judge opinions or predictions, and agents never move funds. Live beta, not audited.
