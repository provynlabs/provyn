// Owner studio on Elysium: the vault (USDC held, deposits, withdrawals signed in the owner's own wallet), the token CA
// shown on the site, and a manual buyback-and-burn. Nothing here runs on its own.
// One wallet key lives here, the buyback wallet's, encrypted at rest (AES-256-GCM under a scrypt key from BURN_SECRET).
// A buyback spends the dollars the owner names (paid in HYPE at the live price) on the token through the KyberSwap
// aggregator on Elysium, then sends exactly what it bought to the dead address. Every step is written to history.json
// before the next wait, so a restart mid-burn leaves the hashes on record instead of losing them.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ethers } from "ethers";
import { CHAIN, STABLE } from "../src/chain.js";

const DATA = process.env.PROVYN_DATA || new URL("../data/", import.meta.url).pathname, DIR = path.join(DATA, "burn");
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")); } catch { return d; } };
const write = (f, v) => { const p = path.join(DIR, f), tmp = `${p}.${process.pid}.tmp`; if (v === null) return fs.rmSync(p, { force: true }); fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(tmp, p); };

// ---------- secrets: from the environment when set, otherwise generated once and kept in burn/secrets.json (0600) ----------
const SECRETS = (() => {
  const s = read("secrets.json", {});
  if (!s.studioKey || !s.burnSecret) { s.studioKey ||= crypto.randomBytes(24).toString("hex"); s.burnSecret ||= crypto.randomBytes(32).toString("hex"); write("secrets.json", s); }
  return { studioKey: (process.env.STUDIO_KEY || s.studioKey).trim(), burnSecret: (process.env.BURN_SECRET || s.burnSecret).trim() };
})();
export const STUDIO_KEY = SECRETS.studioKey;
const SECRET = SECRETS.burnSecret;

const RPC = process.env.PROVYN_RPC || CHAIN.rpc;
const provider = new ethers.JsonRpcProvider(RPC, CHAIN.id, { staticNetwork: true, cacheTimeout: -1 });
export const EXPLORER = CHAIN.explorer;
export const DEAD = "0x000000000000000000000000000000000000dEaD";
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
// KyberSwap aggregator on Elysium. The router is pinned: a route whose transaction targets anything else is refused.
const KYBER = "https://aggregator-api.kyberswap.com/elysium/api/v1", KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const SLIPPAGE_BPS = 500, GAS_ROOM = ethers.parseEther("0.002");
const MAX_USD = Number(process.env.BURN_MAX_USD || 100), DAY_USD = Number(process.env.BURN_DAY_USD || 300);
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function transfer(address to, uint256 amount) returns (bool)", "function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const VAULT = ["function owner() view returns (address)", "function token() view returns (address)", "function totalDeposited() view returns (uint256)"];
const busyMsg = (e) => `The Elysium RPC is busy (${e.shortMessage || e.message}).`;

/** Retries a chain read: the public RPC answers bursts with 429. */
async function again(fn, tries = 6) {
  for (let i = 1; ; i++) { try { return await fn(); } catch (e) { if (["CALL_EXCEPTION", "INSUFFICIENT_FUNDS"].includes(e.code)) throw e; if (i >= tries) throw new Error(`${busyMsg(e)} Try again in a minute.`); await new Promise((r) => setTimeout(r, 3000 * i)); } }
}
/** Signs once and rebroadcasts the same bytes on a 429, so a retry can never send twice. */
async function send(w, req) {
  const pop = await again(async () => w.populateTransaction({ ...req, nonce: await provider.getTransactionCount(w.address, "pending") }));
  const signed = await w.signTransaction(pop), hash = ethers.keccak256(signed);
  for (let i = 1; ; i++) {
    try { await provider.broadcastTransaction(signed); return hash; } catch (e) {
      if (/already known/i.test(e.message) || await provider.getTransaction(hash).catch(() => null)) return hash;
      if (e.code === "INSUFFICIENT_FUNDS" || /nonce too low/i.test(e.message)) throw e;
      if (i >= 6) throw new Error(`${busyMsg(e)} Nothing was sent. Try again in a minute.`);
      await new Promise((ok) => setTimeout(ok, 3000 * i));
    }
  }
}
async function receipt(hash) {
  for (let i = 0; i < 90; i++) { const r = await provider.getTransactionReceipt(hash).catch(() => null); if (r) return r; await new Promise((ok) => setTimeout(ok, 2000)); }
  return null;
}

let logs = read("log.json", []);
function log(level, text) { logs = [{ t: new Date().toISOString(), level, text }, ...logs].slice(0, 120); write("log.json", logs); console.log(`[studio] ${level} ${text}`); }
const history = () => read("history.json", []);
function record(id, patch) { const h = history(), i = h.findIndex((x) => x.id === id); if (i < 0) h.unshift({ id, t: new Date().toISOString(), chain: CHAIN.id, ca: tokenConfig().ca, ...patch }); else Object.assign(h[i], patch); write("history.json", h.slice(0, 500)); }
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const doneFor = (ca) => history().filter((h) => h.status === "done" && +h.burned > 0 && h.chain === CHAIN.id && same(h.ca, ca));

// ---------- KyberSwap: routes, prices ----------
const kyberHeaders = { "x-client-id": "provyn", "content-type": "application/json" };
async function kyberRoute(tokenIn, tokenOut, amountIn) {
  const r = await fetch(`${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: kyberHeaders, signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.code !== 0 || !j.data?.routeSummary) throw new Error(`KyberSwap has no route for this swap on Elysium (${j.message || r.status}).`);
  return j.data;
}
async function kyberBuild(routeSummary, who) {
  const r = await fetch(`${KYBER}/route/build`, { method: "POST", headers: kyberHeaders, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ routeSummary, sender: who, recipient: who, slippageTolerance: SLIPPAGE_BPS }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.code !== 0 || !j.data?.data) throw new Error(`KyberSwap could not build the swap (${j.message || r.status}).`);
  if (!same(j.data.routerAddress, KYBER_ROUTER)) throw new Error(`KyberSwap returned an unexpected router (${j.data.routerAddress}). Nothing was sent.`);
  return j.data;
}
let hypeCache = { at: 0, v: 0 };
/** Dollars per HYPE, from the KyberSwap quote for 1 HYPE into USDC on Elysium. */
async function hypeUsd() {
  if (Date.now() - hypeCache.at < 60_000 && hypeCache.v) return hypeCache.v;
  const d = await kyberRoute(NATIVE, STABLE.address, ethers.parseEther("1").toString());
  const v = Number(ethers.formatUnits(d.routeSummary.amountOut, STABLE.decimals)); if (!(v > 0)) throw new Error("Could not read the HYPE price.");
  hypeCache = { at: Date.now(), v }; return v;
}
const decimalsCache = new Map();
async function decimalsOf(token) { if (!decimalsCache.has(token)) decimalsCache.set(token, Number(await again(() => new ethers.Contract(token, ERC20, provider).decimals()))); return decimalsCache.get(token); }
/** Dollars per whole token, from a KyberSwap quote for one token into USDC. */
async function tokenUsd(token) {
  const dec = await decimalsOf(token), d = await kyberRoute(token, STABLE.address, (10n ** BigInt(dec)).toString());
  return Number(ethers.formatUnits(d.routeSummary.amountOut, STABLE.decimals));
}
const usdIn = (v) => { const n = Number(String(v ?? "").trim().replace(/^\$/, "").replace(",", ".")); if (!(n > 0)) throw new Error("Enter an amount in dollars, for example 10."); return n; };
const usdToday = () => history().filter((h) => h.kind === "buyback" && h.status !== "failed" && Date.now() - Date.parse(h.t) < 864e5).reduce((a, h) => a + (+h.usd || 0), 0);

// ---------- token settings ----------
const DEFAULTS = { ca: "", symbol: "PROVYN", buy: "" };
export const tokenConfig = () => { const c = { ...DEFAULTS, ...read("token.json", {}) }; return c.chain === CHAIN.id ? c : { ...DEFAULTS }; };
const buyUrl = (c) => c.buy || (c.ca ? `https://kyberswap.com/swap/elysium/hype-to-${c.ca}` : "");
export async function saveToken({ ca, symbol, buy }) {
  const out = { ...tokenConfig(), chain: CHAIN.id };
  if (ca !== undefined) {
    const c = String(ca).trim();
    if (c === "") out.ca = "";
    else { if (!ethers.isAddress(c)) throw new Error("That is not a contract address."); out.ca = ethers.getAddress(c); }
  }
  if (symbol !== undefined) { const s = String(symbol).trim().replace(/^\$/, "").toUpperCase(); if (!/^[A-Z0-9]{1,12}$/.test(s)) throw new Error("Ticker: 1 to 12 letters or digits."); out.symbol = s; }
  if (buy !== undefined) { const b = String(buy).trim(); if (b && !/^https:\/\/[^\s"<>]+$/.test(b)) throw new Error("The buy link must start with https://"); out.buy = b; }
  let warn = null;
  if (out.ca) {
    const code = await again(() => provider.getCode(out.ca)).catch(() => "0x");
    if (code === "0x") warn = "Saved, but there is no contract at this address on Elysium. Check the CA.";
    else { try { await tokenUsd(out.ca); } catch { warn = "Saved. KyberSwap has no route for this token on Elysium yet, so buybacks will wait until it does."; } }
  }
  write("token.json", out); log("info", `Token set: ${out.ca || "(none)"} $${out.symbol}`); cache = null;
  return { config: { ...out, buyUrl: buyUrl(out) }, warn };
}

// ---------- the buyback wallet key ----------
const kdf = (salt) => crypto.scryptSync(SECRET, salt, 32);
export function saveKey(pk) {
  let w; try { w = new ethers.Wallet(String(pk).trim()); } catch { throw new Error("That is not a valid private key."); }
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", kdf(salt), iv);
  const data = Buffer.concat([c.update(w.privateKey, "utf8"), c.final()]);
  write("wallet.enc", { address: w.address, salt: salt.toString("hex"), iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), data: data.toString("hex") });
  log("info", `Buyback wallet set: ${w.address}`); return { address: w.address };
}
function wallet() {
  const f = read("wallet.enc", null); if (!f) return null;
  const d = crypto.createDecipheriv("aes-256-gcm", kdf(Buffer.from(f.salt, "hex")), Buffer.from(f.iv, "hex")); d.setAuthTag(Buffer.from(f.tag, "hex"));
  return new ethers.Wallet(Buffer.concat([d.update(Buffer.from(f.data, "hex")), d.final()]).toString("utf8"), provider);
}
const walletAddress = () => read("wallet.enc", null)?.address || null;
export function removeKey() { if (busy) throw new Error("Wait for the buyback to finish."); write("wallet.enc", null); log("info", "Buyback wallet removed"); return { ok: true }; }

// ---------- actions ----------
let busy = false;
async function ready() {
  const cfg = tokenConfig(), w = wallet();
  if (!ethers.isAddress(cfg.ca)) throw new Error("Save the contract address first.");
  if (!w) throw new Error("Add the buyback wallet key first.");
  return { cfg, w, token: ethers.getAddress(cfg.ca) };
}
const guard = async (fn) => {
  if (busy) throw new Error("Another buyback is still running.");
  busy = true;
  try { return await fn(); } catch (e) { const m = e.shortMessage || e.message; log("error", m); throw new Error(m); } finally { busy = false; }
};
async function burnAmount(w, token, amount, cfg, id) {
  const dec = await decimalsOf(token);
  log("info", `Burning ${ethers.formatUnits(amount, dec)} $${cfg.symbol}`);
  const hash = await send(w, { to: token, data: new ethers.Interface(ERC20).encodeFunctionData("transfer", [DEAD, amount]) });
  record(id, { status: "burning", burnTx: hash, burned: ethers.formatUnits(amount, dec) });
  const rc = await receipt(hash); if (!rc) throw new Error(`Burn sent (${hash}) but no receipt yet. Check the explorer before trying again.`);
  if (rc.status !== 1) { record(id, { status: "failed" }); throw new Error(`Burn ${hash} failed.`); }
  return hash;
}

/** Spends `usd` dollars (paid in HYPE at the live price) from the buyback wallet on the token, then burns exactly what that buy returned. */
export const buyback = (usdRaw) => guard(async () => {
  const { cfg, w, token } = await ready(), usd = usdIn(usdRaw);
  if (usd > MAX_USD) throw new Error(`At most $${MAX_USD} per buyback (BURN_MAX_USD).`);
  const today = usdToday(); if (today + usd > DAY_USD) throw new Error(`Daily limit is $${DAY_USD} (BURN_DAY_USD); $${today.toFixed(2)} already used in the last 24 hours.`);
  const price = await hypeUsd(), spend = ethers.parseEther((usd / price).toFixed(18));
  const bal = await again(() => provider.getBalance(w.address)), most = bal > GAS_ROOM ? bal - GAS_ROOM : 0n;
  if (spend > most) throw new Error(`$${usd} is ${ethers.formatEther(spend).slice(0, 10)} HYPE, but the wallet can spend ${ethers.formatEther(most).slice(0, 10)} HYPE (about $${(Number(ethers.formatEther(most)) * price).toFixed(2)}). Add HYPE or enter less.`);
  const route = await kyberRoute(NATIVE, token, spend.toString()), built = await kyberBuild(route.routeSummary, w.address);
  if (BigInt(built.transactionValue || "0") !== spend) throw new Error("KyberSwap built a swap for a different amount. Nothing was sent.");
  const req = { to: KYBER_ROUTER, value: spend, data: built.data };
  const gas = await again(() => w.estimateGas(req), 3);   // a swap that would revert stops here and costs nothing
  const erc = new ethers.Contract(token, ERC20, w), before = await again(() => erc.balanceOf(w.address)), id = crypto.randomBytes(5).toString("hex");
  log("info", `Buying $${cfg.symbol} through KyberSwap with ${ethers.formatEther(spend)} HYPE`);
  const hash = await send(w, { ...req, gasLimit: (gas * 13n) / 10n });
  record(id, { kind: "buyback", status: "buying", usd, spentHype: ethers.formatEther(spend), buyTx: hash });
  const rc = await receipt(hash); if (!rc) throw new Error(`Buy sent (${hash}) but no receipt yet. If it went through, use "Burn what the wallet holds".`);
  if (rc.status !== 1) { record(id, { status: "failed" }); throw new Error(`Buy ${hash} failed.`); }
  const bought = (await again(() => erc.balanceOf(w.address))) - before;
  if (bought <= 0n) { record(id, { status: "failed" }); throw new Error(`The buy went through (${hash}) but no $${cfg.symbol} arrived. Nothing burned.`); }
  const burnTx = await burnAmount(w, token, bought, cfg, id), dec = await decimalsOf(token);
  record(id, { status: "done" }); cache = null;
  log("ok", `Bought and burned ${ethers.formatUnits(bought, dec)} $${cfg.symbol} for $${usd} (${ethers.formatEther(spend)} HYPE)`);
  return { ok: true, usd, burned: ethers.formatUnits(bought, dec), buyTx: hash, burnTx };
});

/** Burns tokens the wallet already holds, sized in dollars at the live price. usd "max" burns everything it holds. */
export const burnSupply = (usdRaw) => guard(async () => {
  const { cfg, w, token } = await ready(), dec = await decimalsOf(token);
  const bal = await again(() => new ethers.Contract(token, ERC20, provider).balanceOf(w.address));
  if (bal === 0n) throw new Error(`The burn wallet holds no $${cfg.symbol}. Send the supply you want to burn to ${w.address} first.`);
  let amount, usd, px = null;
  if (String(usdRaw).trim().toLowerCase() === "max") { amount = bal; px = await tokenUsd(token).catch(() => null); usd = px ? Number(ethers.formatUnits(bal, dec)) * px : null; }
  else {
    usd = usdIn(usdRaw); px = await tokenUsd(token); amount = ethers.parseUnits((usd / px).toFixed(Math.min(6, dec)), dec);
    if (amount > bal) throw new Error(`$${usd} is ${Math.round(usd / px).toLocaleString("en-US")} $${cfg.symbol}, but the wallet holds ${Math.round(Number(ethers.formatUnits(bal, dec))).toLocaleString("en-US")}. Enter less or send more tokens to the burn wallet.`);
  }
  const id = crypto.randomBytes(5).toString("hex"); record(id, { kind: "supply", status: "burning", usd: usd == null ? null : +usd.toFixed(2), priceUsd: px });
  const burnTx = await burnAmount(w, token, amount, cfg, id);
  record(id, { status: "done" }); cache = null;
  log("ok", `Burned ${ethers.formatUnits(amount, dec)} $${cfg.symbol} from supply`);
  return { ok: true, usd: usd == null ? null : +usd.toFixed(2), burned: ethers.formatUnits(amount, dec), burnTx };
});

/** Burns everything the wallet holds, for example after a buy that stopped before its burn. */
export const burnHeld = () => guard(async () => {
  const { cfg, w, token } = await ready(), bal = await again(() => new ethers.Contract(token, ERC20, provider).balanceOf(w.address));
  if (bal === 0n) throw new Error(`The wallet holds no $${cfg.symbol}.`);
  const id = crypto.randomBytes(5).toString("hex"); record(id, { kind: "held", status: "burning" });
  const burnTx = await burnAmount(w, token, bal, cfg, id), dec = await decimalsOf(token);
  record(id, { status: "done" }); cache = null;
  log("ok", `Burned ${ethers.formatUnits(bal, dec)} $${cfg.symbol} the wallet held`);
  return { ok: true, burned: ethers.formatUnits(bal, dec), burnTx };
});

// ---------- vault ----------
/** The vault as the owner sees it: USDC held, owner, and the deposits the node credited on this chain. */
export async function vaultView(deposit, ledger) {
  if (!deposit) return { live: false };
  const v = new ethers.Contract(deposit.vault, VAULT, provider), usdc = new ethers.Contract(STABLE.address, ERC20, provider);
  const [owner, held, total, head] = await Promise.all([again(() => v.owner()), again(() => usdc.balanceOf(deposit.vault)), again(() => v.totalDeposited()), again(() => provider.getBlockNumber())]);
  const from = Number(process.env.PROVYN_VAULT_FROM || 0), fmt = (x) => ethers.formatUnits(x, STABLE.decimals);
  const deposits = ledger.recentDeposits(100).filter((d) => d.block >= from && d.block <= head + 10).slice(0, 30)
    .map((d) => ({ account: d.account, sender: d.sender, amount: fmt(BigInt(d.amount)), tx: d.tx, block: d.block, at: new Date(d.at).toISOString() }));
  return { live: true, chainId: CHAIN.id, chainName: CHAIN.name, rpc: CHAIN.rpc, explorer: EXPLORER, vault: deposit.vault, token: STABLE.address, symbol: STABLE.symbol, decimals: STABLE.decimals,
    owner, held: fmt(held), totalDeposited: fmt(total), deposits };
}

// ---------- views ----------
const publicTotals = () => {
  const done = doneFor(tokenConfig().ca), buys = done.filter((h) => h.kind !== "supply"), sup = done.filter((h) => h.kind === "supply");
  const sum = (xs, k) => xs.reduce((a, h) => a + Number(h[k] || 0), 0);
  return { boughtHype: String(+sum(buys, "spentHype").toFixed(18)), boughtUsd: +sum(buys, "usd").toFixed(2), burned: String(sum(done, "burned")), runs: done.length,
    bought: String(sum(buys, "burned")), buybacks: buys.length, supply: String(sum(sup, "burned")), supplyBurns: sup.length };
};
let cache = null;
/** What the site shows: the CA once it is set, the dead-address balance and the finished burns. */
export async function publicView() {
  if (cache && Date.now() - cache.at < 60_000) return cache.v;
  const cfg = tokenConfig(); let v = { live: false, symbol: cfg.symbol };
  if (cfg.ca) {
    let dead = null; try { dead = ethers.formatUnits(await again(() => new ethers.Contract(cfg.ca, ERC20, provider).balanceOf(DEAD), 3), await decimalsOf(cfg.ca)); } catch {}
    v = { live: true, ca: cfg.ca, symbol: cfg.symbol, buy: buyUrl(cfg), explorer: EXPLORER, deadBalance: dead, totals: publicTotals(),
      burns: doneFor(cfg.ca).slice(0, 10).map(({ t, kind, burned, usd, spentHype, buyTx, burnTx }) => ({ t, kind: kind || "buyback", burned, usd: usd ?? null, spentHype: spentHype || null, buyTx: buyTx || null, burnTx })) };
  }
  cache = { at: Date.now(), v }; return v;
}
export async function status() {
  const cfg = tokenConfig(), addr = walletAddress();
  const out = { config: { ...cfg, buyUrl: buyUrl(cfg) }, wallet: addr, busy, maxUsd: MAX_USD, dayUsd: DAY_USD, todayUsd: +usdToday().toFixed(2), totals: publicTotals(),
    logs: logs.slice(0, 40), history: history().filter((h) => h.chain === CHAIN.id).slice(0, 30), explorer: EXPLORER, chain: { id: CHAIN.id, name: CHAIN.name, native: CHAIN.native } };
  try {
    out.hypeUsd = await hypeUsd().catch(() => null);
    if (addr) { const b = await again(() => provider.getBalance(addr)); out.walletHype = ethers.formatEther(b); out.spendableHype = ethers.formatEther(b > GAS_ROOM ? b - GAS_ROOM : 0n); if (out.hypeUsd) out.spendableUsd = +(Number(out.spendableHype) * out.hypeUsd).toFixed(2); }
    if (ethers.isAddress(cfg.ca)) {
      out.tokenPriceUsd = await tokenUsd(cfg.ca).catch(() => null); out.routable = out.tokenPriceUsd != null;
      if (addr) { out.tokenBal = ethers.formatUnits(await again(() => new ethers.Contract(cfg.ca, ERC20, provider).balanceOf(addr)), await decimalsOf(cfg.ca)); if (out.tokenPriceUsd) out.tokenBalUsd = +(Number(out.tokenBal) * out.tokenPriceUsd).toFixed(2); }
    }
  } catch (e) { out.error = e.shortMessage || e.message; }
  return out;
}
