// Provyn node API.
//   GET  /v1/node                   who this node is, chain, fee, payment schemes (public)
//   GET  /v1/skills                 the skills agents are built from (public)
//   GET  /v1/agents                 the market: listed agents with price and paid / refunded counts (public)
//   GET  /v1/agents/:id             one agent's full spec and its hash (public)
//   POST /v1/agents                 publish or update an agent you own (signed: you are the seller)
//   POST /v1/agents/:id/listing     list or unlist your agent (signed, owner)
//   POST /v1/agents/:id/call        call an agent. Without payment: 402 with the price (x402). With X-PAYMENT: the
//                                   price is held, the agent runs, the reads are replayed; paid only if they match.
//   GET  /v1/receipts/:id           a call's signed receipt (public: receipts are made to be checked)
//   GET  /v1/account                balance, earnings, caps, recent calls (signed)
//   POST /v1/account/caps           set your own per-call and 24-hour spending caps (signed)
//   GET  /v1/feed  /v1/stats        recent calls (no accounts) and totals (public)
//   POST /v1/try                    one real call to a flagship agent, paid by the node's try account (public, rate limited)
import { createServer } from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, normalize, extname } from "node:path";
import { randomBytes } from "node:crypto";
import { signReceipt, verifyReceipt } from "../src/receipt.js";
import { makeVerifier } from "../src/auth.js";
import { toMicro, fromMicro } from "../src/money.js";
import { checkSpec, specHash, FLAGSHIP } from "../src/agents.js";
import { skillList } from "../src/skills.js";
import { execute, validate, checkInput } from "../src/engine.js";
import { STABLE, CHAIN } from "../src/chain.js";
const NET = CHAIN.name.toLowerCase().replace(/\s+/g, "-"), CUR = STABLE.symbol;
import { DEPOSIT_TOPIC } from "./deposits.js";

const MAX_BODY = 64 * 1024;
const http = (status, msg, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const b64json = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

export function createApp({ ledger, key, rpc, verifyRpc, runner = null, feePct = 10, deposit = null, tryAccount = null,
  tryPerHour = 30, tryPerIp = 4, maxParallel = 8, trustProxy = false, web = null, log = () => {} }) {
  const check = makeVerifier();
  let running = 0;
  // chain head, cached, for the page's live block counter
  let head = { block: null, at: 0 };
  const headNow = async () => { if (Date.now() - head.at > 4000) { try { head = { block: parseInt(await rpc.call("eth_blockNumber", []), 16), at: Date.now() }; } catch {} } return head; };

  // Flagship agents belong to the node; their whole price goes to the node.
  for (const spec of FLAGSHIP) { const s = checkSpec(spec); ledger.putAgent(s, { creator: key.id, hash: specHash(s), price: toMicro(s.price), flagship: true }); }
  for (const c of ledger.openCalls()) closeRefund(c, "interrupted"); // a crash mid-call: nothing was delivered, refund

  function closeRefund(c, why) {
    const receipt = signReceipt(body(c, { status: "refunded", reason: why, paid: 0n, cut: 0n }), key);
    ledger.closeCall(c.id, { status: "refunded", receipt: JSON.stringify(receipt) });
  }
  const payments = new Map(); // call id -> { scheme, tx } for calls paid by an on-chain transaction
  function body(c, { status, reason = null, paid, cut, run = null, check: v = null }) {
    const price = BigInt(c.price), agent = ledger.agent(c.agent), pay = payments.get(c.id);
    return {
      v: 2, kind: "agent-call", call: c.id, agent: c.agent, spec: agent?.hash ?? null, account: c.try ? "try" : c.account, seller: c.creator,
      chain: CHAIN.id, block: run?.block ?? null, input: run?.inputHash ?? null, output: run?.outputHash ?? null,
      validation: v ? { method: "replay every chain read at the pinned block", source: verifyRpc.host, reads: v.reads, mismatched: v.mismatched, ok: v.ok } : null,
      // every read the agent made (method, params pinned to the block, sha256 of the result): replay them on any RPC with `provyn audit`
      reads: run?.reads ?? null,
      price: fromMicro(price) + " " + CUR, paid: fromMicro(paid) + " " + CUR, refund: fromMicro(price - paid) + " " + CUR, sellerCut: fromMicro(cut) + " " + CUR,
      status, reason, opened: new Date(c.opened).toISOString(), closed: new Date().toISOString(),
      settlement: pay ? "onchain" : "ledger", payment: pay ? { scheme: pay.scheme, tx: pay.tx, block: pay.block, amount: fromMicro(pay.amount) + " " + CUR } : null,
    };
  }

  // The x402 offer for one agent.
  function offer(agent, url) {
    const spec = JSON.parse(agent.spec);
    return {
      x402Version: 1, error: "X-PAYMENT header is required",
      accepts: [{
        scheme: "provyn-prepaid", network: NET, maxAmountRequired: String(agent.price), asset: STABLE.address,
        payTo: deposit?.vault ?? key.id, resource: url, description: `${spec.name}: ${spec.about}`, mimeType: "application/json", maxTimeoutSeconds: 60,
        extra: { agent: agent.id, spec: agent.hash, price: fromMicro(BigInt(agent.price)) + " " + CUR, decimals: 6, inputs: spec.inputs,
          pay: "sign the request with your account key; the price is held from your prepaid balance and refunded if validation fails",
          fund: deposit ? { chainId: deposit.chainId, vault: deposit.vault, token: STABLE.address } : null },
      }, ...(deposit ? [{
        scheme: "provyn-onchain", network: NET, maxAmountRequired: String(agent.price), asset: STABLE.address,
        payTo: deposit.vault, resource: url, description: `${spec.name}: ${spec.about}`, mimeType: "application/json", maxTimeoutSeconds: 120,
        extra: { agent: agent.id, spec: agent.hash, price: fromMicro(BigInt(agent.price)) + " " + CUR, decimals: 6, inputs: spec.inputs,
          pay: `send deposit(account, amount >= price) to the vault on ${CHAIN.name}, then retry with X-PAYMENT {scheme:'provyn-onchain', payload:{tx, key, ts, nonce, sig}}. The node reads that transaction on chain, credits it to your account and charges this call from it; a refund stays on your balance.`,
          method: "deposit(bytes20 account, uint256 amount)", vault: deposit.vault, chainId: deposit.chainId },
      }] : [])],
    };
  }

  // Reads one vault Deposit from a mined transaction and credits it, once. Returns the credited amount.
  async function takeOnchainPayment(txHash, account) {
    if (!deposit) throw http(400, "this node has no vault: use provyn-prepaid");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash || ""))) throw http(400, "payload.tx must be a transaction hash");
    const rc = await rpc.call("eth_getTransactionReceipt", [txHash]);
    if (!rc) throw http(409, "that transaction is not mined yet; retry in a few seconds");
    if (rc.status !== "0x1") throw http(402, "that transaction reverted");
    const head = parseInt(await rpc.call("eth_blockNumber", []), 16), block = parseInt(rc.blockNumber, 16);
    if (head - block < 1) throw http(409, "wait for one more block, then retry");
    const log_ = (rc.logs || []).find((l) => l.address.toLowerCase() === deposit.vault.toLowerCase() && l.topics?.[0] === DEPOSIT_TOPIC && ("0x" + l.topics[1].slice(2, 42)).toLowerCase() === account.toLowerCase());
    if (!log_) throw http(402, "no vault deposit to your account in that transaction");
    const amount = BigInt(log_.data.slice(0, 66)), sender = "0x" + log_.topics[2].slice(26);
    const id = `${txHash}:${parseInt(log_.logIndex, 16)}`, who = account.toLowerCase();
    ledger.deposit({ id, account: who, sender, amount, tx: txHash, block }); // no-op if the watcher already credited it
    if (!ledger.useDeposit(id, who)) throw http(409, "that deposit already paid for a call; pay from your balance with provyn-prepaid");
    log(`onchain payment ${fromMicro(amount)} to ${account.slice(0, 10)} tx ${txHash.slice(0, 12)}`);
    return { amount, block };
  }

  // Shared by paid calls and the try account.
  async function runCall({ account, agent, input, isTry = false, payment = null }) {
    if (running >= maxParallel) throw http(503, "the node is busy, try again in a few seconds");
    const spec = JSON.parse(agent.spec);
    const clean = checkInput(spec, input);
    const id = "0x" + randomBytes(32).toString("hex");
    if (payment) payments.set(id, payment);
    let c;
    try { c = ledger.openCall({ id, account, agent: agent.id, creator: agent.creator, price: BigInt(agent.price), isTry }); }
    catch (e) { payments.delete(id); throw e; }
    running++;
    try {
      let run, v;
      try { run = await execute(spec, clean, { rpc, runner }); }
      catch (e) { closeRefund(c, "agent failed: " + e.message.slice(0, 200)); throw http(e.status || 502, e.message, { call: c.id, refunded: true }); }
      try { v = await validate(verifyRpc, run.reads); } catch (e) { v = { reads: run.reads.length, mismatched: run.reads.length, ok: false }; }
      const price = BigInt(c.price), ok = v.ok;
      const cut = ok ? (agent.creator === key.id ? 0n : price * BigInt(100 - feePct) / 100n) : 0n;
      const receipt = signReceipt(body(c, { status: ok ? "paid" : "refunded", reason: ok ? null : "validation failed: the replayed reads did not match", paid: ok ? price : 0n, cut, run, check: v }), key);
      ledger.closeCall(c.id, { status: ok ? "paid" : "refunded", creatorCut: cut, node: key.id, block: run.block, reads: run.reads.length, ms: run.ms, receipt: JSON.stringify(receipt) });
      log(`call ${agent.id} ${c.id.slice(0, 10)} ${ok ? "paid" : "refunded"} ${run.reads.length} reads ${run.ms}ms`);
      return { call: c.id, status: receipt.status, output: run.output, receipt };
    } finally { running--; payments.delete(id); }
  }

  // try-account rate limits
  const tryLog = [], perIp = new Map();
  const ipOf = (req) => (trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";

  // Owner studio on Elysium (vault, token CA, buyback wallet, buyback and burn). The engine is loaded on first use, so a node
  // without it (or without ethers installed) still serves everything else.
  let T = null; const engine = async () => (T ??= await import("./studio.mjs"));
  const misses = new Map(), dig = (x) => crypto.createHash("sha256").update(String(x)).digest();
  async function studioRoute(req, p, json) {
    const t = await engine(), ip = ipOf(req), now = Date.now(), m = (misses.get(ip) || []).filter((x) => now - x < 600_000);
    if (m.length >= 10) throw http(429, "Too many wrong keys. Wait 10 minutes.");
    if (!crypto.timingSafeEqual(dig(req.headers["x-studio-key"] || ""), dig(t.STUDIO_KEY))) { misses.set(ip, [...m, now]); if (misses.size > 5000) misses.clear(); throw http(401, "Wrong studio key."); }
    // the owner is authenticated here, so engine errors ("add the wallet first", "no route", a busy RPC) are shown as written
    try { return await studioAction(t, `${req.method} ${p.slice("/v1/studio".length)}`, json); } catch (e) { throw e.status ? e : http(400, e.shortMessage || e.message); }
  }
  async function studioAction(t, k, json) {
    if (k === "GET /status") return t.status();
    if (k === "GET /vault") return t.vaultView(deposit, ledger);
    if (k === "POST /token") return t.saveToken(json());
    if (k === "POST /wallet") return t.saveKey(json().privateKey || "");
    if (k === "DELETE /wallet") return t.removeKey();
    if (k === "POST /buyback") return t.buyback(json().usd);
    if (k === "POST /supply") return t.burnSupply(json().usd);
    if (k === "POST /burn-held") return t.burnHeld();
    throw http(404, "not found");
  }

  async function route(req, res, url) {
    const p = url.pathname, m = req.method;
    const raw = m === "POST" ? await readBody(req) : "";
    const json = () => { try { return raw ? JSON.parse(raw) : {}; } catch { throw http(400, "body must be JSON"); } };
    const signed = () => { const a = check(req, raw); if (a.error) throw http(401, a.error); ledger.ensure(a.account, a.pub); return a; };

    if (m === "GET" && p === "/v1/node") return {
      node: { id: key.id, pub: key.pub }, chain: { id: CHAIN.id, name: CHAIN.name, native: CHAIN.native, rpc: CHAIN.rpc, explorer: CHAIN.explorer }, currency: CUR, feePct,
      payment: { x402Version: 1, schemes: deposit ? ["provyn-onchain", "provyn-prepaid"] : ["provyn-prepaid"],
        note: "provyn-onchain: each call is paid by its own vault deposit transaction, verified on chain before the agent runs. provyn-prepaid: calls are charged from a balance funded by earlier deposits. Gasless EIP-3009 is not offered: transferWithAuthorization was not found on the bridged USDC here." },
      validation: { method: "replay", primary: rpc.host, verifier: verifyRpc.host, independent: rpc.host !== verifyRpc.host },
      scripts: runner ? runner.kind : null, deposit, try: !!tryAccount,
    };
    if (m === "GET" && p === "/v1/skills") return { skills: skillList() };
    if (m === "GET" && p === "/v1/token") { try { return await (await engine()).publicView(); } catch (e) { return { live: false, ca: "", symbol: null, burns: [], error: "token view unavailable" }; } }
    if (p.startsWith("/v1/studio/")) return studioRoute(req, p, json);
    if (m === "GET" && p === "/v1/head") { const h = await headNow(); return { chain: CHAIN.id, block: h.block, at: h.at ? new Date(h.at).toISOString() : null }; }
    if (m === "POST" && p === "/v1/agents/check") { const s = checkSpec(json()); const cur = ledger.agent(s.id); return { ok: true, spec: s, hash: specHash(s), idTaken: !!cur }; }
    if (m === "GET" && p === "/v1/agents") return { agents: ledger.agents().map(pub) };
    let mm;
    if (m === "GET" && (mm = p.match(/^\/v1\/agents\/([a-z0-9-]+)$/))) {
      const a = ledger.agent(mm[1]); if (!a || !a.listed) throw http(404, "no such agent");
      return { ...pub(a), spec: JSON.parse(a.spec) };
    }
    if (m === "POST" && p === "/v1/agents") {
      const who = signed(), s = checkSpec(json());
      const a = ledger.putAgent(s, { creator: who.account, hash: specHash(s), price: toMicro(s.price) });
      log(`agent ${s.id} by ${who.account.slice(0, 10)}`);
      return { ...pub(a), spec: s };
    }
    if (m === "POST" && (mm = p.match(/^\/v1\/agents\/([a-z0-9-]+)\/listing$/))) {
      const who = signed(); if (!ledger.listAgent(mm[1], who.account, !!json().listed)) throw http(404, "not your agent");
      return { ok: true };
    }
    if (m === "POST" && (mm = p.match(/^\/v1\/agents\/([a-z0-9-]+)\/call$/))) {
      const agent = ledger.agent(mm[1]); if (!agent || !agent.listed) throw http(404, "no such agent");
      const pay = req.headers["x-payment"];
      if (!pay) { res.writeHead(402, { "content-type": "application/json" }); res.end(JSON.stringify(offer(agent, url.href))); return null; }
      let pl; try { pl = JSON.parse(Buffer.from(String(pay), "base64").toString()); } catch { throw http(400, "X-PAYMENT must be base64 JSON"); }
      if (!["provyn-prepaid", "provyn-onchain"].includes(pl.scheme) || !pl.payload) throw http(400, "unsupported payment scheme (use provyn-onchain or provyn-prepaid)");
      const { key: k, ts, nonce, sig, maxAmount } = pl.payload;
      const a = check({ method: m, url: req.url, headers: { "x-provyn-key": k, "x-provyn-ts": ts, "x-provyn-nonce": nonce, "x-provyn-sig": sig } }, raw);
      if (a.error) throw http(401, a.error);
      if (maxAmount == null || BigInt(maxAmount) < BigInt(agent.price)) throw http(402, "the price is above the maxAmount you signed for");
      ledger.ensure(a.account, a.pub);
      let payment = null;
      if (pl.scheme === "provyn-onchain") { const got = await takeOnchainPayment(pl.payload.tx, a.account); payment = { scheme: "provyn-onchain", tx: pl.payload.tx, block: got.block, amount: got.amount }; }
      const r = await runCall({ account: a.account, agent, input: json().input, payment });
      res.writeHead(200, { "content-type": "application/json", "x-payment-response": b64json({ success: r.status === "paid", transaction: payment ? payment.tx : r.call, call: r.call, network: NET, payer: a.account, paid: r.receipt.paid }) });
      res.end(JSON.stringify(r)); return null;
    }
    if (m === "GET" && (mm = p.match(/^\/v1\/receipts\/(0x[0-9a-f]{64})$/))) {
      const c = ledger.call(mm[1]); if (!c?.receipt) throw http(404, "no receipt for that call"); return JSON.parse(c.receipt);
    }
    if (m === "POST" && p === "/v1/verify") return verifyReceipt(json());
    if (m === "GET" && p === "/v1/account") {
      const who = signed(), a = ledger.account(who.account);
      return { account: a.id, balance: fromMicro(BigInt(a.balance)), held: fromMicro(BigInt(a.held)), earned: fromMicro(BigInt(a.earned)),
        caps: { perCall: a.cap_call == null ? null : fromMicro(BigInt(a.cap_call)), perDay: a.cap_day == null ? null : fromMicro(BigInt(a.cap_day)) },
        calls: ledger.calls(a.id).map((c) => ({ ...c, price: fromMicro(BigInt(c.price)), paid: c.paid == null ? null : fromMicro(BigInt(c.paid)) })),
        deposits: ledger.deposits(a.id).map((d) => ({ ...d, amount: fromMicro(BigInt(d.amount)) })),
        agents: ledger.agents().filter((x) => x.creator === a.id).map(pub) };
    }
    if (m === "POST" && p === "/v1/account/caps") {
      const who = signed(), b = json(), mc = (v) => (v == null || v === "" ? null : toMicro(v));
      ledger.setCaps(who.account, mc(b.perCall), mc(b.perDay)); return { ok: true };
    }
    if (m === "GET" && p === "/v1/feed") return { calls: ledger.feed(40).map((c) => ({ ...c, price: fromMicro(BigInt(c.price)), paid: c.paid == null ? null : fromMicro(BigInt(c.paid))})) };
    if (m === "GET" && p === "/v1/stats") {
      const t = ledger.totals();
      return { ...t, volume: fromMicro(BigInt(t.volume)), creators: fromMicro(BigInt(t.creators)), deposited: fromMicro(BigInt(t.deposited)) };
    }
    if (m === "POST" && p === "/v1/try") {
      if (!tryAccount) throw http(404, "this node has no try account");
      const b = json(), agent = ledger.agent(String(b.agent || ""));
      if (!agent?.flagship) throw http(400, "try works with the flagship agents only");
      const now = Date.now(), ip = ipOf(req);
      while (tryLog.length && tryLog[0] < now - 3_600_000) tryLog.shift();
      const mine = (perIp.get(ip) || []).filter((t) => t > now - 3_600_000);
      if (tryLog.length >= tryPerHour) throw http(429, "the try account has used its calls for this hour");
      if (mine.length >= tryPerIp) throw http(429, `${tryPerIp} free calls per hour from one address`);
      const r = await runCall({ account: tryAccount, agent, input: b.input, isTry: true });
      tryLog.push(now); mine.push(now); perIp.set(ip, mine);
      return r;
    }
    throw http(404, "not found");
  }
  const pub = (a) => {
    const s = JSON.parse(a.spec);
    return { id: a.id, name: s.name, about: s.about, inputs: s.inputs, steps: s.steps.map((x) => x.skill), rules: (s.rules || []).length, script: s.script?.worker ?? null,
      price: fromMicro(BigInt(a.price)), seller: a.creator, flagship: !!a.flagship, hash: a.hash, paid: a.paid_calls ?? 0, refunded: a.refunded_calls ?? 0,
      sellerEarned: fromMicro(BigInt(a.creator_earned ?? 0)), created: a.created, updated: a.updated };
  };

  return createServer(async (req, res) => {
    const proto = trustProxy && req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const url = new URL(req.url, `${proto}://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) { req.url = "/v1/" + req.url.slice(5); url.pathname = "/v1/" + url.pathname.slice(5); }
    if (web && !url.pathname.startsWith("/v1/")) return serveStatic(web, url.pathname, res);
    res.setHeader("access-control-allow-origin", "*");
    if (url.pathname.startsWith("/v1/studio/") || url.pathname.startsWith("/api/studio/")) res.removeHeader("access-control-allow-origin");
    res.setHeader("access-control-allow-headers", "content-type, x-payment, x-provyn-key, x-provyn-ts, x-provyn-nonce, x-provyn-sig");
    res.setHeader("access-control-expose-headers", "x-payment-response");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    try {
      const out = await route(req, res, url);
      if (out !== null) { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(out)); }
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500 && status !== 502 && status !== 503) log("error " + e.stack);
      if (!res.headersSent) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ error: status === 500 ? "internal error" : e.message, ...(e.call ? { call: e.call, refunded: e.refunded } : {}) })); }
    }
  });
}

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain" };
async function serveStatic(root, path, res) {
  let rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, "");
  if (rel.includes("..")) { res.writeHead(400); return res.end(); }
  if (!rel || rel.endsWith("/")) rel += "index.html";
  if (!extname(rel)) rel += ".html";
  try {
    const b = await readFile(join(root, rel));
    res.writeHead(200, { "content-type": TYPES[extname(rel)] || "application/octet-stream", "cache-control": /\.(jpg|png|svg)$/.test(rel) ? "public, max-age=86400" : "no-cache", "x-content-type-options": "nosniff" });
    res.end(b);
  } catch { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); }
}

function readBody(req) {
  return new Promise((ok, bad) => {
    let n = 0; const parts = [];
    req.on("data", (b) => { n += b.length; if (n > MAX_BODY) { bad(http(413, "body too large")); req.destroy(); } else parts.push(b); });
    req.on("end", () => ok(Buffer.concat(parts).toString()));
    req.on("error", bad);
  });
}
