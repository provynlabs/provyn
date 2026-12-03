// Provyn SDK. Your account is an ed25519 key in ~/.provyn/account.key (made on first use). Calls go over x402:
// ask -> 402 with the price -> check it against your limits -> pay by signing -> output + signed receipt.
//
//   import { provyn } from "@provynlabs/provyn";
//   const p = provyn({ limits: { perCall: "0.05", total: "1", agents: ["token-xray"] } });
//   const { output, receipt } = await p.call("token-xray", { token: "0x…" });
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home, nodeId, verifyReceipt } from "./receipt.js";
import { message } from "./auth.js";
import { toMicro, fromMicro } from "./money.js";
export { verifyReceipt } from "./receipt.js";

export const DEFAULT_NODE = process.env.PROVYN_NODE || "https://provynagent.com/v1";

export function accountKey(dir = home()) {
  const file = join(dir, "account.key");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  }
  const priv = createPrivateKey(readFileSync(file));
  const pub = createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64");
  return { priv, pub, id: nodeId(pub) };
}

function signParts(key, method, path, body) {
  const ts = String(Date.now()), nonce = randomBytes(12).toString("hex");
  return { key: key.pub, ts, nonce, sig: sign(null, Buffer.from(message(method, path, ts, nonce, body)), key.priv).toString("base64") };
}

export class LimitError extends Error {}

export function provyn({ node = DEFAULT_NODE, key = accountKey(), limits = {}, fetch: f = fetch } = {}) {
  const base = node.replace(/\/+$/, ""), root = new URL(base);
  // Spend limits are enforced here before anything is signed. Set server-side caps too: setCaps().
  const cap = { perCall: limits.perCall != null ? toMicro(limits.perCall) : null, total: limits.total != null ? toMicro(limits.total) : null, agents: limits.agents || null };
  let spent = 0n;

  async function req(method, p, body, signed = false, extra = {}) {
    const path = root.pathname.replace(/\/+$/, "") + p, raw = body === undefined ? "" : JSON.stringify(body);
    const h = { "content-type": "application/json", ...extra };
    if (signed) { const s = signParts(key, method, path, raw); Object.assign(h, { "x-provyn-key": s.key, "x-provyn-ts": s.ts, "x-provyn-nonce": s.nonce, "x-provyn-sig": s.sig }); }
    const r = await f(root.origin + path, { method, headers: h, body: raw || undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, body: j, headers: r.headers, path, raw };
  }
  const ok = (r) => { if (r.status >= 400) throw Object.assign(new Error(r.body.error || `HTTP ${r.status}`), { status: r.status, body: r.body }); return r.body; };

  return {
    account: key.id,
    spent: () => fromMicro(spent),
    node: async () => ok(await req("GET", "/node")),
    agents: async () => ok(await req("GET", "/agents")).agents,
    agent: async (id) => ok(await req("GET", "/agents/" + id)),
    me: async () => ok(await req("GET", "/account", undefined, true)),
    setCaps: async (perCall, perDay) => ok(await req("POST", "/account/caps", { perCall, perDay }, true)),
    publish: async (spec) => ok(await req("POST", "/agents", spec, true)),
    // Returns the x402 offer without paying.
    // Returns the x402 offer without paying. scheme: "provyn-prepaid" (default) or "provyn-onchain".
    async quote(id, input = {}, scheme = "provyn-prepaid") {
      const r = await req("POST", `/agents/${id}/call`, { input });
      if (r.status !== 402) ok(r);
      const o = r.body.accepts.find((a) => a.scheme === scheme);
      if (!o) throw new Error(`this node does not offer ${scheme}`);
      return o;
    },
    // opts.tx: pay this call with an on-chain vault deposit (deposit(account, amount) on Robinhood Chain) instead of the balance.
    async call(id, input = {}, opts = {}) {
      if (cap.agents && !cap.agents.includes(id)) throw new LimitError(`agent ${id} is not in your allowed list`);
      const scheme = opts.tx ? "provyn-onchain" : "provyn-prepaid";
      const offer = await this.quote(id, input, scheme), price = BigInt(offer.maxAmountRequired);
      if (cap.perCall != null && price > cap.perCall) throw new LimitError(`${id} costs ${fromMicro(price)} USDG, above your per-call limit of ${fromMicro(cap.perCall)}`);
      if (cap.total != null && spent + price > cap.total) throw new LimitError(`this call would pass your total limit of ${fromMicro(cap.total)} USDG`);
      const path = root.pathname.replace(/\/+$/, "") + `/agents/${id}/call`, raw = JSON.stringify({ input });
      const pay = { x402Version: 1, scheme: offer.scheme, network: offer.network, payload: { ...signParts(key, "POST", path, raw), maxAmount: String(price), ...(opts.tx ? { tx: opts.tx } : {}) } };
      const r = ok(await req("POST", `/agents/${id}/call`, { input }, false, { "x-payment": Buffer.from(JSON.stringify(pay)).toString("base64") }));
      if (r.status === "paid") spent += price;
      const v = verifyReceipt(r.receipt);
      if (!v.ok) throw new Error("the node returned a receipt that does not verify: " + v.reason);
      return r;
    },
    receipt: async (callId) => ok(await req("GET", "/receipts/" + callId)),
  };
}
