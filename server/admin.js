#!/usr/bin/env node
// Operator tool, run on the node's machine: node server/admin.js credit <account> <amount> [note] | balance <account> | stats
import { join } from "node:path";
import { openLedger } from "./ledger.js";
import { toMicro, fromMicro } from "../src/money.js";
const l = openLedger(join(process.env.PROVYN_DATA || "./data", "ledger.db"));
const [cmd, a, amt, ...note] = process.argv.slice(2);
if (cmd === "credit") { l.ensure(a, ""); const r = l.credit(a, toMicro(amt), note.join(" ") || "operator credit"); console.log(a, "balance", fromMicro(BigInt(r.balance))); }
else if (cmd === "balance") { const r = l.account(a); console.log(r ? fromMicro(BigInt(r.balance)) : "no such account"); }
else if (cmd === "stats") console.log(l.totals());
else console.log("usage: credit <account> <amount> [note] | balance <account> | stats");
