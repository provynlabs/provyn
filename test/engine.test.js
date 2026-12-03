import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSpec, evalRules, parseRule, specHash, FLAGSHIP } from "../src/agents.js";
import { openLedger } from "../server/ledger.js";
import { signReceipt, verifyReceipt, nodeKey } from "../src/receipt.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("flagship specs are valid and hashes are stable", () => {
  for (const s of FLAGSHIP) { const c = checkSpec(s); assert.equal(specHash(c), specHash(checkSpec(s))); }
});
test("rules: parse, compare numbers held as strings, no eval", () => {
  assert.deepEqual(parseRule("burn.burnedPct >= 1"), { path: "burn.burnedPct", op: ">=", value: 1 });
  assert.throws(() => parseRule("process.exit()"));
  const fired = evalRules([{ if: "u.usdc > 1", say: "rich" }, { if: "c.proxy == true", level: "risk", say: "proxy" }], { u: { usdc: "3.5" }, c: { proxy: false } });
  assert.deepEqual(fired.map((f) => f.say), ["rich"]);
});
test("checkSpec rejects bad specs", () => {
  const ok = { id: "abc", name: "A", price: "0.01", inputs: { t: "address" }, steps: [{ as: "m", skill: "token.meta", args: { token: "$input.t" } }] };
  assert.ok(checkSpec(ok));
  assert.throws(() => checkSpec({ ...ok, price: "9" }), /price/);
  assert.throws(() => checkSpec({ ...ok, steps: [{ as: "m", skill: "wallet.send", args: {} }] }), /unknown skill/);
  assert.throws(() => checkSpec({ ...ok, steps: [{ as: "m", skill: "token.meta", args: { token: "$input.nope" } }] }), /not one of/);
});
test("ledger: hold, pay with seller cut, refund, caps", () => {
  const l = openLedger(":memory:");
  l.ensure("buyer", "k"); l.credit("buyer", 100000n);
  l.openCall({ id: "c1", account: "buyer", agent: "a", creator: "seller", price: 20000n });
  assert.equal(l.account("buyer").held, 20000);
  l.closeCall("c1", { status: "paid", creatorCut: 18000n, node: "node" });
  assert.equal(l.account("buyer").balance, 80000); assert.equal(l.account("seller").earned, 18000); assert.equal(l.account("node").earned, 2000);
  l.openCall({ id: "c2", account: "buyer", agent: "a", creator: "seller", price: 20000n });
  l.closeCall("c2", { status: "refunded" });
  assert.equal(l.account("buyer").balance, 80000);
  l.setCaps("buyer", 10000n, null);
  assert.throws(() => l.openCall({ id: "c3", account: "buyer", agent: "a", creator: "seller", price: 20000n }), /per-call cap/);
  assert.throws(() => l.openCall({ id: "c4", account: "nobody", agent: "a", creator: "s", price: 1n }), /fund/);
});
test("receipts verify and fail when changed", () => {
  const key = nodeKey(mkdtempSync(join(tmpdir(), "pv-")));
  const r = signReceipt({ v: 1, call: "0x1", paid: "0.020000 USDC" }, key);
  assert.equal(verifyReceipt(r).ok, true);
  assert.equal(verifyReceipt({ ...r, paid: "0.020001 USDC" }).ok, false);
});
