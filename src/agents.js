// Agents are data, not code: a list of skill steps, IF rules over their results, an optional sandboxed script, and a
// price per call. The node runs them; anyone can read the spec and its hash is in every receipt.
import { createHash } from "node:crypto";
import { SKILLS } from "./skills.js";
import { canonical } from "./receipt.js";

export const specHash = (spec) => "sha256:" + createHash("sha256").update(canonical(stripMeta(spec))).digest("hex");
const stripMeta = ({ id, name, about, price, inputs, steps, rules, script }) => ({ id, name, about, price, inputs, steps, rules: rules || [], script: script || null });

// ---------- IF rules: "path op value", no eval ----------
const OPS = { "==": (a, b) => a === b, "!=": (a, b) => a !== b, ">": (a, b) => a > b, "<": (a, b) => a < b, ">=": (a, b) => a >= b, "<=": (a, b) => a <= b };
const RULE = /^\s*([a-zA-Z_][\w.]*)\s*(==|!=|>=|<=|>|<)\s*(.+?)\s*$/;
export function parseRule(s) {
  const m = RULE.exec(String(s || ""));
  if (!m) throw new Error(`rule "${s}" must look like: step.field > 10`);
  let v; try { v = JSON.parse(m[3]); } catch { throw new Error(`rule "${s}": the value must be a number, true, false, null or "text"`); }
  return { path: m[1], op: m[2], value: v };
}
const get = (o, path) => path.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
export function evalRules(rules, ctx) {
  const fired = [];
  for (const r of rules || []) {
    const { path, op, value } = parseRule(r.if);
    let got = get(ctx, path);
    if (typeof value === "number" && typeof got === "string" && got.trim() !== "" && !isNaN(+got)) got = +got;
    if (got !== undefined && OPS[op](got, value)) fired.push({ if: r.if, level: r.level || "info", say: r.say });
  }
  return fired;
}

// ---------- validation of a spec submitted from the Studio ----------
const ID = /^[a-z0-9][a-z0-9-]{2,39}$/, STEP = /^[a-z][a-zA-Z0-9]{0,23}$/;
export function checkSpec(spec, { maxPrice = 5, minPrice = 0.001 } = {}) {
  const e = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  if (!spec || typeof spec !== "object") e("spec must be an object");
  if (!ID.test(spec.id || "")) e("id: 3-40 chars, lowercase letters, digits and dashes");
  if (!spec.name || String(spec.name).length > 48) e("name: 1-48 characters");
  if (String(spec.about || "").length > 280) e("about: at most 280 characters");
  const price = Number(spec.price);
  if (!(price >= minPrice && price <= maxPrice)) e(`price: between ${minPrice} and ${maxPrice} USDG per call`);
  const inputs = spec.inputs || {};
  if (typeof inputs !== "object" || Object.keys(inputs).length > 4) e("inputs: at most 4");
  for (const [k, t] of Object.entries(inputs)) { if (!STEP.test(k)) e(`input name "${k}" is not allowed`); if (!["address", "txhash"].includes(t)) e(`input ${k}: type must be address or txhash`); }
  if (!Array.isArray(spec.steps) || !spec.steps.length || spec.steps.length > 8) e("steps: 1 to 8");
  const names = new Set();
  for (const s of spec.steps) {
    if (!STEP.test(s.as || "") || names.has(s.as) || s.as === "input" || s.as === "flags" || s.as === "script") e(`step name "${s.as}" is missing, repeated or reserved`);
    names.add(s.as);
    const sk = SKILLS[s.skill]; if (!sk) e(`unknown skill "${s.skill}"`);
    for (const k of Object.keys(sk.inputs)) {
      const v = s.args?.[k];
      if (typeof v !== "string") e(`step ${s.as}: ${s.skill} needs ${k}`);
      if (v.startsWith("$input.")) { if (!(v.slice(7) in inputs)) e(`step ${s.as}: ${v} is not one of the agent's inputs`); }
      else if (!/^0x[0-9a-fA-F]{40}$/.test(v)) e(`step ${s.as}: ${k} must be $input.<name> or a fixed address`);
    }
  }
  if ((spec.rules || []).length > 12) e("rules: at most 12");
  for (const r of spec.rules || []) {
    parseRule(r.if);
    if (!["info", "warn", "risk"].includes(r.level || "info")) e("rule level: info, warn or risk");
    if (!r.say || String(r.say).length > 140) e("every rule needs a sentence to say (max 140 chars)");
  }
  if (spec.script) {
    if (!["node", "python"].includes(spec.script.worker)) e("script worker: node or python");
    if (typeof spec.script.code !== "string" || spec.script.code.length > 8000) e("script code: up to 8000 characters");
  }
  return { ...stripMeta(spec), price: price.toFixed(6) };
}

// ---------- the flagship agents the node ships with ----------
export const FLAGSHIP = [
  {
    id: "token-xray", name: "Token X-Ray", price: "0.020000",
    about: "Due diligence on any Robinhood Chain token before you touch it: supply, burned share, proxy and owner, with plain-language flags.",
    inputs: { token: "address" },
    steps: [
      { as: "meta", skill: "token.meta", args: { token: "$input.token" } },
      { as: "burn", skill: "token.burned", args: { token: "$input.token" } },
      { as: "code", skill: "contract.probe", args: { address: "$input.token" } },
    ],
    rules: [
      { if: "code.proxy == true", level: "risk", say: "Upgradeable proxy: whoever controls the admin can change how the token works." },
      { if: "code.ownerRenounced == false", level: "warn", say: "The contract still has an owner who can call owner-only functions." },
      { if: "code.ownerRenounced == true", level: "info", say: "Ownership is renounced." },
      { if: "burn.burnedPct >= 1", level: "info", say: "At least 1% of supply sits at the dead or zero address." },
      { if: "burn.burnedPct == 0", level: "info", say: "Nothing has been burned." },
    ],
  },
  {
    id: "wallet-lens", name: "Wallet Lens", price: "0.010000",
    about: "What an address is and what it holds on Robinhood Chain: ETH, USDG, activity, and whether it is a contract.",
    inputs: { address: "address" },
    steps: [
      { as: "wallet", skill: "wallet.native", args: { address: "$input.address" } },
      { as: "usd", skill: "wallet.usdg", args: { address: "$input.address" } },
      { as: "head", skill: "chain.head", args: {} },
    ],
    rules: [
      { if: "wallet.contract == true", level: "info", say: "This address is a contract, not a person's wallet." },
      { if: "wallet.txCount == 0", level: "warn", say: "This address has never sent a transaction." },
      { if: "wallet.txCount > 1000", level: "info", say: "Very active: more than 1,000 transactions sent." },
      { if: "usd.usdg > 0", level: "info", say: "Holds USDG." },
    ],
  },
  {
    id: "tx-explain", name: "Tx Explain", price: "0.010000",
    about: "Paste a transaction hash, get back what it did: status, gas, and every token transfer, burns marked.",
    inputs: { tx: "txhash" },
    steps: [{ as: "tx", skill: "tx.decode", args: { tx: "$input.tx" } }],
    rules: [
      { if: "tx.status == \"reverted\"", level: "risk", say: "The transaction failed and changed nothing (gas was still spent)." },
      { if: "tx.status == \"success\"", level: "info", say: "The transaction succeeded." },
    ],
  },
];
