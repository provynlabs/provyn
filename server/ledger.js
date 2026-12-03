// Ledger in SQLite (node:sqlite): accounts, agents, calls, deposits. All money is integer micro-USDC.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openLedger(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, pub TEXT NOT NULL, balance INTEGER NOT NULL DEFAULT 0,
      held INTEGER NOT NULL DEFAULT 0, earned INTEGER NOT NULL DEFAULT 0, cap_call INTEGER, cap_day INTEGER, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS credits (n INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, creator TEXT NOT NULL, spec TEXT NOT NULL, hash TEXT NOT NULL,
      price INTEGER NOT NULL, flagship INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, account TEXT NOT NULL, agent TEXT NOT NULL, creator TEXT NOT NULL,
      price INTEGER NOT NULL, opened INTEGER NOT NULL, closed INTEGER, status TEXT NOT NULL, paid INTEGER, creator_cut INTEGER,
      block INTEGER, reads INTEGER, ms INTEGER, receipt TEXT, try INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS calls_account ON calls(account, opened);
    CREATE INDEX IF NOT EXISTS calls_agent ON calls(agent, status);
    CREATE TABLE IF NOT EXISTS deposits (id TEXT PRIMARY KEY, account TEXT NOT NULL, sender TEXT NOT NULL, amount INTEGER NOT NULL, tx TEXT NOT NULL, block INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS paid_deposits (id TEXT PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL);
  `);
  const q = {
    get: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    ins: db.prepare("INSERT OR IGNORE INTO accounts (id, pub, created) VALUES (?, ?, ?)"),
    setPub: db.prepare("UPDATE accounts SET pub = ? WHERE id = ? AND pub = ''"),
    credit: db.prepare("UPDATE accounts SET balance = balance + ? WHERE id = ?"),
    earn: db.prepare("UPDATE accounts SET balance = balance + ?, earned = earned + ? WHERE id = ?"),
    creditLog: db.prepare("INSERT INTO credits (account, amount, note, at) VALUES (?, ?, ?, ?)"),
    hold: db.prepare("UPDATE accounts SET balance = balance - ?, held = held + ? WHERE id = ? AND balance >= ?"),
    release: db.prepare("UPDATE accounts SET balance = balance + ?, held = held - ? WHERE id = ?"),
    caps: db.prepare("UPDATE accounts SET cap_call = ?, cap_day = ? WHERE id = ?"),
    spentDay: db.prepare("SELECT COALESCE(SUM(price), 0) AS s FROM calls WHERE account = ? AND opened > ? AND status IN ('open', 'paid')"),
    aIns: db.prepare(`INSERT INTO agents (id, creator, spec, hash, price, flagship, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET spec = excluded.spec, hash = excluded.hash, price = excluded.price, updated = excluded.updated`),
    aGet: db.prepare("SELECT * FROM agents WHERE id = ?"),
    aList: db.prepare(`SELECT a.*, (SELECT COUNT(*) FROM calls c WHERE c.agent = a.id AND c.status = 'paid') AS paid_calls,
      (SELECT COUNT(*) FROM calls c WHERE c.agent = a.id AND c.status = 'refunded') AS refunded_calls,
      (SELECT COALESCE(SUM(creator_cut), 0) FROM calls c WHERE c.agent = a.id) AS creator_earned
      FROM agents a WHERE listed = 1 ORDER BY flagship DESC, paid_calls DESC, created ASC`),
    aListed: db.prepare("UPDATE agents SET listed = ? WHERE id = ? AND creator = ?"),
    cIns: db.prepare("INSERT INTO calls (id, account, agent, creator, price, opened, status, try) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)"),
    cGet: db.prepare("SELECT * FROM calls WHERE id = ?"),
    cOpen: db.prepare("SELECT * FROM calls WHERE status = 'open'"),
    cClose: db.prepare("UPDATE calls SET closed = ?, status = ?, paid = ?, creator_cut = ?, block = ?, reads = ?, ms = ?, receipt = ? WHERE id = ? AND status = 'open'"),
    cMine: db.prepare("SELECT id, agent, price, opened, closed, status, paid, block FROM calls WHERE account = ? ORDER BY opened DESC LIMIT ?"),
    feed: db.prepare("SELECT id, agent, price, closed, status, paid, block, reads, ms, try FROM calls WHERE status IN ('paid', 'refunded') ORDER BY closed DESC LIMIT ?"),
    dGet: db.prepare("SELECT 1 FROM deposits WHERE id = ?"),
    dIns: db.prepare("INSERT INTO deposits (id, account, sender, amount, tx, block, at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    dList: db.prepare("SELECT amount, tx, block, at FROM deposits WHERE account = ? ORDER BY block DESC LIMIT ?"),
    dRecent: db.prepare("SELECT account, sender, amount, tx, block, at FROM deposits ORDER BY at DESC LIMIT ?"),
    mGet: db.prepare("SELECT v FROM meta WHERE k = ?"),
    mSet: db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
    totals: db.prepare(`SELECT (SELECT COUNT(*) FROM calls WHERE status = 'paid') AS paid, (SELECT COUNT(*) FROM calls WHERE status = 'refunded') AS refunded,
      (SELECT COALESCE(SUM(paid), 0) FROM calls WHERE try = 0) AS volume, (SELECT COALESCE(SUM(creator_cut), 0) FROM calls WHERE try = 0) AS creators,
      (SELECT COUNT(*) FROM calls WHERE try = 1 AND status IN ('paid','refunded')) AS tryCalls,
      (SELECT COALESCE(SUM(reads), 0) FROM calls WHERE status IN ('paid','refunded')) AS reads,
      (SELECT COUNT(*) FROM agents WHERE listed = 1) AS agents, (SELECT COUNT(DISTINCT creator) FROM agents WHERE listed = 1) AS sellers,
      (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COALESCE(SUM(amount), 0) FROM deposits) AS deposited, (SELECT MIN(opened) FROM calls) AS since`),
  };
  const tx = (fn) => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const http = (status, msg) => Object.assign(new Error(msg), { status });

  return {
    account: (id) => q.get.get(id) || null,
    ensure(id, pub) { q.ins.run(id, pub, Date.now()); if (pub) q.setPub.run(pub, id); return q.get.get(id); },
    credit(id, amount, note = "") {
      return tx(() => { if (!q.get.get(id)) throw http(404, "unknown account"); q.credit.run(amount, id); q.creditLog.run(id, amount, note, Date.now()); return q.get.get(id); });
    },
    setCaps: (id, call, day) => q.caps.run(call, day, id),
    // Holds the price from the caller's balance, after checking their own spend caps.
    openCall({ id, account, agent, creator, price, isTry = false }) {
      return tx(() => {
        const a = q.get.get(account);
        if (!a) throw http(402, "no balance yet: fund the account first");
        if (a.cap_call != null && price > BigInt(a.cap_call)) throw http(403, "this call costs more than your per-call cap");
        if (a.cap_day != null && BigInt(q.spentDay.get(account, Date.now() - 86_400_000).s) + price > BigInt(a.cap_day)) throw http(403, "this call would pass your 24-hour spending cap");
        if (q.hold.run(price, price, account, price).changes !== 1) throw http(402, "balance too low for this call");
        q.cIns.run(id, account, agent, creator, price, Date.now(), isTry ? 1 : 0);
        return q.cGet.get(id);
      });
    },
    // paid: the hold is spent, creator gets their cut, the node keeps the rest. refunded: the hold goes back.
    closeCall(id, { status, creatorCut = 0n, node = null, block = null, reads = 0, ms = 0, receipt = null }) {
      return tx(() => {
        const c = q.cGet.get(id);
        if (!c || c.status !== "open") return c;
        const price = BigInt(c.price);
        if (status === "paid") {
          q.release.run(0n, price, c.account);
          if (creatorCut > 0n) { q.ins.run(c.creator, "", Date.now()); q.earn.run(creatorCut, creatorCut, c.creator); }
          if (price - creatorCut > 0n && node) { q.ins.run(node, "", Date.now()); q.earn.run(price - creatorCut, price - creatorCut, node); }
        } else q.release.run(price, price, c.account);
        q.cClose.run(Date.now(), status, status === "paid" ? price : 0n, status === "paid" ? creatorCut : 0n, block, reads, ms, receipt, id);
        return q.cGet.get(id);
      });
    },
    call: (id) => q.cGet.get(id),
    openCalls: () => q.cOpen.all(),
    calls: (account, n = 20) => q.cMine.all(account, n),
    feed: (n = 30) => q.feed.all(n),
    putAgent(spec, { creator, hash, price, flagship = false }) {
      const now = Date.now(), cur = q.aGet.get(spec.id);
      if (cur && cur.creator !== creator) throw http(409, `agent id "${spec.id}" belongs to another seller`);
      q.aIns.run(spec.id, creator, JSON.stringify(spec), hash, price, flagship ? 1 : 0, cur?.created ?? now, now);
      return q.aGet.get(spec.id);
    },
    agent: (id) => q.aGet.get(id) || null,
    agents: () => q.aList.all(),
    listAgent: (id, creator, on) => q.aListed.run(on ? 1 : 0, id, creator).changes === 1,
    deposit({ id, account, sender, amount, tx: hash, block }) {
      return tx(() => {
        if (q.dGet.get(id)) return false;
        q.ins.run(account, "", Date.now()); q.credit.run(amount, account);
        q.dIns.run(id, account, sender, amount, hash, block, Date.now()); q.creditLog.run(account, amount, "deposit " + hash, Date.now());
        return true;
      });
    },
    deposits: (account, n = 10) => q.dList.all(account, n),
    recentDeposits: (n = 50) => q.dRecent.all(n),
    // A vault deposit can pay for exactly one call with the provyn-onchain scheme, whether the watcher or the call credited it.
    useDeposit(id, account) {
      return tx(() => {
        const d = db.prepare("SELECT account FROM deposits WHERE id = ?").get(id);
        if (!d || d.account !== account) return false;
        return db.prepare("INSERT OR IGNORE INTO paid_deposits (id, account, at) VALUES (?, ?, ?)").run(id, account, Date.now()).changes === 1;
      });
    },
    meta: (k) => q.mGet.get(k)?.v ?? null,
    setMeta: (k, v) => q.mSet.run(k, String(v)),
    totals: () => q.totals.get(),
    close: () => db.close(),
  };
}
