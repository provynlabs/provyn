// Audits a receipt without trusting the node that signed it. Everything is checked against an RPC the auditor picks:
//   1. signature   the receipt is the one the node signed (ed25519, offline)
//   2. chain       the RPC is on the chain the receipt names
//   3. reads       every chain read in the receipt, replayed at its pinned block on the auditor's RPC, gives the same result hash
//   4. answer      with the agent's public spec and the caller's input, the agent is run again at the same block on the
//                  auditor's RPC; its output hash must equal the one in the receipt (the node cannot have made the answer up)
//   5. payment     for a call paid on chain, the vault deposit is read from the auditor's RPC
// A check that cannot run (an old v1 receipt without reads, no input given, an agent with a script) is reported as skipped,
// never as passed.
import { rpcClient, replay, CHAIN, isTx } from "./chain.js";
import { execute, sha } from "./engine.js";
import { specHash } from "./agents.js";
import { verifyReceipt } from "./receipt.js";

const DEPOSIT_TOPIC = "0x6c362c23daa171c50a02f9217f2c1a49915ed78f671d2114ecb1896fc7462fa1";

export async function auditReceipt(receipt, { rpc: rpcUrl = CHAIN.rpc, spec = null, input = null } = {}) {
  const rpc = rpcClient(rpcUrl), checks = [];
  const add = (name, status, detail) => checks.push({ check: name, status, detail });

  const sig = verifyReceipt(receipt);
  add("signature", sig.ok ? "pass" : "fail", sig.ok ? `signed by node ${receipt.node.id}` : sig.reason);

  const chainId = parseInt(await rpc.call("eth_chainId", []), 16);
  add("chain", chainId === receipt.chain ? "pass" : "fail", `your RPC ${rpc.host} is on chain ${chainId}; the receipt says ${receipt.chain}`);

  if (!Array.isArray(receipt.reads) || !receipt.reads.length) add("reads", "skipped", "this receipt does not list its reads (receipts before v2); nothing to replay");
  else {
    const r = await replay(rpc, receipt.reads);
    add("reads", r.ok ? "pass" : "fail", `${r.reads} reads replayed at block ${receipt.block} on ${rpc.host}, ${r.mismatched} mismatched`);
  }

  if (!spec) add("answer", "skipped", "no agent spec given");
  else if (specHash(spec) !== receipt.spec) add("answer", "fail", `the spec you have hashes to ${specHash(spec)}, the receipt names ${receipt.spec}`);
  else if (spec.script) add("answer", "skipped", "this agent runs a sandboxed script; its reads are replayed above, its script is not re-run here");
  else if (!input) add("answer", "skipped", "no input given (pass the key=value pairs of the call to recompute the answer)");
  else if (sha(JSON.stringify(input)) !== receipt.input) add("answer", "fail", "the input you gave is not the input of this call (its hash differs)");
  else {
    const run = await execute(spec, input, { rpc, block: receipt.block });
    add("answer", run.outputHash === receipt.output ? "pass" : "fail",
      run.outputHash === receipt.output ? `recomputed on ${rpc.host} at block ${receipt.block}: same output hash` : `recomputed output ${run.outputHash} differs from the receipt's ${receipt.output}`);
  }

  if (receipt.settlement !== "onchain" || !receipt.payment) add("payment", "skipped", "paid from a prepaid balance (ledger), not by its own transaction");
  else if (!isTx(receipt.payment.tx)) add("payment", "fail", "the receipt's payment transaction is not a hash");
  else {
    const rc = await rpc.call("eth_getTransactionReceipt", [receipt.payment.tx]);
    const dep = rc && rc.status === "0x1" && (rc.logs || []).find((l) => l.topics?.[0] === DEPOSIT_TOPIC);
    add("payment", dep ? "pass" : "fail", dep ? `deposit ${receipt.payment.tx} confirmed on ${rpc.host} (vault ${dep.address})` : `no successful vault deposit in ${receipt.payment.tx} on ${rpc.host}`);
  }

  const failed = checks.filter((c) => c.status === "fail").length;
  return { ok: failed === 0 && checks.some((c) => c.check === "reads" && c.status === "pass"), call: receipt.call, agent: receipt.agent, block: receipt.block, rpc: rpc.host, checks };
}
