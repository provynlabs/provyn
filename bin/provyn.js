#!/usr/bin/env node
// provyn <command>
//   account                      your account id (an ed25519 key in ~/.provyn) and, on the node, balance and calls
//   agents                       the market
//   quote <agent>                the x402 price of one call
//   call <agent> key=value …     call an agent; --max 0.05 refuses anything pricier; --tx 0x… pays with that vault deposit
//   caps <perCall|-> <perDay|->  server-side spending caps for your account
//   publish <spec.json>          publish or update your agent
//   verify <receipt.json>        check a receipt's signature offline
//   audit <call id|receipt.json> [key=value …] [--rpc URL]
//                                check a call without trusting the node: replay every read on your own RPC at the
//                                pinned block and, with the call's input, recompute the agent's answer there
//   mcp                          run as an MCP server for Claude, Cursor and other agents
// Node: PROVYN_NODE (default https://provynagent.com/v1)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { provyn, accountKey, verifyReceipt } from "../src/client.js";
import { home } from "../src/receipt.js";

const [cmd, ...args] = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf("--" + n); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const out = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));
const die = (m) => { console.error("provyn: " + m); process.exit(1); };

try {
  if (cmd === "mcp") { (await import("../src/mcp.js")).serve(); }
  else if (cmd === "account") { const k = accountKey(); try { out(await provyn({ key: k }).me()); } catch (e) { out({ account: k.id, node: e.message }); } }
  else if (cmd === "agents") { for (const a of await provyn().agents()) console.log(`${a.id.padEnd(18)} ${a.price.padStart(9)} USDC  ${String(a.paid).padStart(5)} paid ${String(a.refunded).padStart(3)} refunded  ${a.name}`); }
  else if (cmd === "quote") { const o = await provyn().quote(args[0] || die("which agent?")); out({ agent: o.extra.agent, price: o.extra.price, inputs: o.extra.inputs, scheme: o.scheme, spec: o.extra.spec }); }
  else if (cmd === "call") {
    const max = flag("max"), tx = flag("tx"), id = args.shift() || die("which agent?");
    const input = Object.fromEntries(args.map((a) => a.split("=")).filter((x) => x.length === 2));
    const r = await provyn({ limits: max ? { perCall: max } : {} }).call(id, input, tx ? { tx } : {});
    const dir = join(home(), "receipts"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, r.call + ".json"), JSON.stringify(r.receipt, null, 2));
    writeFileSync(join(dir, r.call + ".input.json"), JSON.stringify(input));   // kept so `provyn audit` can recompute the answer
    out(r.output); console.error(`\n${r.status} · ${r.receipt.paid} · ${r.receipt.validation?.reads ?? 0} reads replayed, ${r.receipt.validation?.mismatched ?? "?"} mismatched · receipt ${join(dir, r.call + ".json")}`);
  }
  else if (cmd === "caps") { const v = (x) => (x == null || x === "-" ? null : x); out(await provyn().setCaps(v(args[0]), v(args[1]))); }
  else if (cmd === "publish") { out(await provyn().publish(JSON.parse(readFileSync(args[0] || die("spec file?"), "utf8")))); }
  else if (cmd === "audit") {
    const rpc = flag("rpc") || undefined, target = args.shift() || die("which call? a call id (0x…) or a receipt file");
    const { auditReceipt } = await import("../src/audit.js"), { existsSync } = await import("node:fs");
    const dir = join(home(), "receipts"), isId = /^0x[0-9a-f]{64}$/.test(target);
    const receipt = isId ? (existsSync(join(dir, target + ".json")) ? JSON.parse(readFileSync(join(dir, target + ".json"), "utf8")) : await provyn().receipt(target)) : JSON.parse(readFileSync(target, "utf8"));
    let input = Object.fromEntries(args.map((a) => a.split("=")).filter((x) => x.length === 2));
    const saved = join(dir, receipt.call + ".input.json");
    if (!Object.keys(input).length && existsSync(saved)) input = JSON.parse(readFileSync(saved, "utf8"));
    const spec = (await provyn().agent(receipt.agent).catch(() => null))?.spec || null;
    const r = await auditReceipt(receipt, { rpc, spec, input: Object.keys(input).length ? input : null });
    for (const c of r.checks) console.log(`${c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : "–"} ${c.check.padEnd(9)} ${c.detail}`);
    console.log(r.ok ? "\nok: checked on your RPC, nothing taken on the node's word" : "\nNOT ok"); process.exit(r.ok ? 0 : 1);
  }
  else if (cmd === "verify") { const r = verifyReceipt(JSON.parse(readFileSync(args[0] || die("receipt file?"), "utf8"))); out(r); process.exit(r.ok ? 0 : 1); }
  else out(readFileSync(new URL(import.meta.url)).toString().split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
} catch (e) { die(e.message); }
