// Runs an agent: pinned chain reads -> IF rules -> optional sandboxed script -> output. Then validates by replaying
// every read on a second RPC at the same block. The caller pays only when the replay matches.
import { createHash, randomBytes } from "node:crypto";
import { openReader, replay, isAddr, isTx, CHAIN } from "./chain.js";
import { SKILLS } from "./skills.js";
import { evalRules } from "./agents.js";

export const sha = (s) => "sha256:" + createHash("sha256").update(s).digest("hex");

export function checkInput(spec, input) {
  const out = {};
  for (const [k, t] of Object.entries(spec.inputs || {})) {
    const v = String(input?.[k] ?? "").trim();
    if (t === "address" && !isAddr(v)) throw Object.assign(new Error(`${k} must be a 0x address (40 hex characters)`), { status: 400 });
    if (t === "txhash" && !isTx(v)) throw Object.assign(new Error(`${k} must be a transaction hash (0x + 64 hex)`), { status: 400 });
    out[k] = v;
  }
  return out;
}

export async function execute(spec, input, { rpc, runner = null, scriptMs = 8000, block = null }) {
  const t0 = Date.now();
  const r = await openReader(rpc, block);
  const ctx = { input };
  for (const s of spec.steps) {
    const args = {};
    for (const [k, v] of Object.entries(s.args || {})) args[k] = v.startsWith("$input.") ? input[v.slice(7)] : v;
    ctx[s.as] = await SKILLS[s.skill].run(r, args);
  }
  const flags = evalRules(spec.rules, ctx);
  let script = null;
  if (spec.script) {
    if (!runner) throw Object.assign(new Error("this node does not run scripts"), { status: 501 });
    script = await runScript(runner, spec.script, { ...ctx, flags }, scriptMs);
  }
  const { input: _, ...steps } = ctx;
  const output = { agent: spec.id, chain: CHAIN.id, block: r.blockNumber, steps, flags, ...(script ? { script } : {}) };
  return { output, reads: r.reads, block: r.blockNumber, ms: Date.now() - t0, outputHash: sha(JSON.stringify(output)), inputHash: sha(JSON.stringify(input)) };
}

export const validate = (rpc, reads) => replay(rpc, reads);

// The script gets the step results as JSON on a file, runs with no network, and must print one JSON value last.
export async function runScript(runner, { worker, code }, data, ms) {
  const id = "0x" + randomBytes(32).toString("hex");
  const box = await runner.create(id, worker);
  try {
    const b64 = (s) => Buffer.from(s).toString("base64");
    const file = worker === "node" ? "main.mjs" : "main.py";
    const run = worker === "node" ? "node main.mjs" : "python3 main.py";
    const cmd = `echo ${b64(JSON.stringify(data))} | base64 -d > input.json && echo ${b64(code)} | base64 -d > ${file} && ${run}`;
    let out = "", err = "";
    const ac = new AbortController();
    const h = runner.exec(box, cmd, { onData: (k, b) => { if (k === "stdout") out += b; else err += b; if (out.length > 65536) h.kill(); }, signal: ac.signal });
    const timer = setTimeout(() => h.kill(), ms);
    const res = await h.done; clearTimeout(timer);
    if (res.code !== 0) throw Object.assign(new Error(`script failed (exit ${res.code}): ${err.trim().slice(-300)}`), { status: 422 });
    const last = out.trim().split("\n").pop();
    try { return JSON.parse(last); } catch { throw Object.assign(new Error("script must print a JSON value on its last line"), { status: 422 }); }
  } finally { await runner.destroy(box); }
}
