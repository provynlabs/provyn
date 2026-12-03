// Chain access for skills: plain JSON-RPC, no web3 library.
// Every read a skill makes goes through a Reader pinned to one block, and is recorded (method, params, sha256 of the
// result). The validator replays that list against another RPC at the same block: if any result differs, the call
// is not paid.
import { createHash } from "node:crypto";

// Elysium: Kinetiq's Arbitrum Orbit L2 on Hyperliquid. Gas is HYPE; the dollar is the canonical bridged USDC.
export const CHAIN = { id: 99901, name: "Elysium", native: "HYPE", rpc: "https://rpc.elysium.kinetiq.xyz", explorer: "https://elysium.kinetiq.xyz" };
export const STABLE = { symbol: "USDC", address: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", decimals: 6 };
export const DEAD = ["0x000000000000000000000000000000000000dEaD", "0x0000000000000000000000000000000000000000"];

const sha = (s) => createHash("sha256").update(s).digest("hex");
// What gets compared: the consensus content of a result, in canonical form (keys sorted, hex lowercased).
// Providers add their own fields to receipts, transactions and blocks; those are dropped so the replay compares
// what the chain agreed on, not how one RPC formats it.
const PICK = {
  eth_getTransactionReceipt: (r) => r && { status: r.status, blockNumber: r.blockNumber, blockHash: r.blockHash, transactionHash: r.transactionHash, from: r.from, to: r.to, gasUsed: r.gasUsed,
    logs: (r.logs || []).map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex })) },
  eth_getTransactionByHash: (t) => t && { hash: t.hash, blockNumber: t.blockNumber, from: t.from, to: t.to, value: t.value, input: t.input, nonce: t.nonce },
  eth_getBlockByNumber: (b) => b && { number: b.number, hash: b.hash, timestamp: b.timestamp, baseFeePerGas: b.baseFeePerGas ?? null, txs: (b.transactions || []).length },
};
const canon = (v) => Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}" : JSON.stringify(v ?? null);
export const resultHash = (r, method) => "sha256:" + sha(canon(PICK[method] ? PICK[method](r) : r).toLowerCase());

export function rpcClient(url, { timeout = 20_000, retries = 2, parallel = 4 } = {}) {
  let id = 0, busy = 0; const queue = [];
  // A few requests at a time: public RPCs rate-limit bursts. A rate-limit answer is retried with backoff;
  // any other error from the chain is final.
  const slot = () => (busy < parallel ? (busy++, Promise.resolve()) : new Promise((ok) => queue.push(ok)));
  const free = () => { const next = queue.shift(); next ? next() : busy--; };
  const limited = (e) => /rate.?limit|too many|exceeded|429|capacity/i.test(e.message || "");
  async function call(method, params) {
    await slot();
    try {
      let last;
      for (let i = 0; i <= retries + 4; i++) {
        try {
          const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeout) });
          if (r.status === 429) throw new Error(`${method}: HTTP 429 rate limited`);
          const j = await r.json();
          if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: true });
          return j.result;
        } catch (e) {
          last = e;
          if (limited(e)) { await new Promise((ok) => setTimeout(ok, 300 * 2 ** Math.min(i, 4))); continue; }
          if (e.rpc || i >= retries) throw e; // the chain answered with an error: retrying won't change it
          await new Promise((ok) => setTimeout(ok, 400 * (i + 1)));
        }
      }
      throw last;
    } finally { free(); }
  }
  return { url, call, host: new URL(url).host };
}

// Methods a skill may use. Each takes the block tag as its last param, so the read is reproducible.
const PINNED = {
  eth_call: (p, b) => [p[0], b],
  eth_getBalance: (p, b) => [p[0], b],
  eth_getCode: (p, b) => [p[0], b],
  eth_getStorageAt: (p, b) => [p[0], p[1], b],
  eth_getTransactionCount: (p, b) => [p[0], b],
  eth_getBlockByNumber: (p, b) => [b, false],
};
// Reads that don't depend on the block (a mined transaction does not change).
const FIXED = new Set(["eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_chainId"]);

export async function openReader(rpc, pin = null) {
  // pin everything to the head at the start of the call, or to `pin` when an auditor recomputes a past call
  const block = pin != null ? "0x" + Number(pin).toString(16) : await rpc.call("eth_blockNumber", []);
  const reads = [];
  async function read(method, params = []) {
    let full;
    if (PINNED[method]) full = PINNED[method](params, block);
    else if (FIXED.has(method)) full = params;
    else throw new Error(`skills may not call ${method}`);
    const result = await rpc.call(method, full);
    reads.push({ method, params: full, result: resultHash(result, method) });
    return result;
  }
  return { block, blockNumber: parseInt(block, 16), reads, read };
}

// Replays every recorded read on `rpc` and compares result hashes.
export async function replay(rpc, reads) {
  const checked = [];
  for (const r of reads) {
    let got;
    try { got = resultHash(await rpc.call(r.method, r.params), r.method); } catch (e) { got = "error:" + e.message; }
    checked.push({ method: r.method, ok: got === r.result });
  }
  const bad = checked.filter((c) => !c.ok).length;
  return { reads: checked.length, mismatched: bad, ok: checked.length > 0 && bad === 0 };
}

// ---------- ABI helpers (only what the skills need) ----------
export const SEL = { name: "0x06fdde03", symbol: "0x95d89b41", decimals: "0x313ce567", totalSupply: "0x18160ddd", balanceOf: "0x70a08231", owner: "0x8da5cb5b" };
export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const SLOT = {
  impl: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",  // EIP-1967 implementation
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103", // EIP-1967 admin
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50", // EIP-1967 beacon (bridged tokens use these)
};
export const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
export const isTx = (h) => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
export const pad = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
export const word = (hex, i = 0) => hex.replace(/^0x/, "").slice(i * 64, i * 64 + 64);
export const toAddr = (w) => "0x" + w.slice(-40);
export const big = (hex) => (hex && hex !== "0x" ? BigInt(hex.length > 66 ? "0x" + word(hex) : hex) : 0n);
export const zeroAddr = (a) => /^0x0{40}$/.test(a);

export function decodeString(hex) {
  const h = (hex || "").replace(/^0x/, "");
  if (!h) return null;
  if (h.length === 64) return Buffer.from(h, "hex").toString("utf8").replace(/\0+$/, "") || null; // bytes32 tokens
  try {
    const off = Number(BigInt("0x" + h.slice(0, 64))) * 2, len = Number(BigInt("0x" + h.slice(off, off + 64)));
    return Buffer.from(h.slice(off + 64, off + 64 + len * 2), "hex").toString("utf8");
  } catch { return null; }
}

// Fixed-point formatting of an integer amount with `dec` decimals, trimmed.
export function units(v, dec = 18, keep = 6) {
  const neg = v < 0n, x = neg ? -v : v, base = 10n ** BigInt(dec);
  const whole = x / base, frac = (x % base).toString().padStart(dec, "0").slice(0, keep).replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}
