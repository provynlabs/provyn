// Skills: the building blocks agents are made of. Every skill is read-only: it reads Elysium through the
// pinned Reader (so the validator can replay it) and returns plain JSON. No skill signs or sends a transaction.
import { SEL, TRANSFER, SLOT, DEAD, STABLE, isAddr, isTx, pad, word, toAddr, big, zeroAddr, decodeString, units } from "./chain.js";

const need = (cond, msg) => { if (!cond) throw Object.assign(new Error(msg), { status: 400 }); };
const tryCall = async (r, to, data) => { try { const x = await r.read("eth_call", [{ to, data }]); return x && x !== "0x" ? x : null; } catch { return null; } };

async function tokenMeta(r, token) {
  const [name, symbol, dec, supply] = await Promise.all([tryCall(r, token, SEL.name), tryCall(r, token, SEL.symbol), tryCall(r, token, SEL.decimals), tryCall(r, token, SEL.totalSupply)]);
  if (supply === null) return null;
  const decimals = dec === null ? 18 : Number(big(dec));
  return { token, name: decodeString(name), symbol: decodeString(symbol), decimals, totalSupply: units(big(supply), decimals), raw: { totalSupply: big(supply).toString() } };
}
async function balanceOf(r, token, holder) { const x = await tryCall(r, token, SEL.balanceOf + pad(holder)); return x === null ? null : big(x); }

export const SKILLS = {
  "chain.head": {
    title: "Chain head", about: "Block number, time and base fee the call was pinned to.",
    inputs: {},
    async run(r) {
      const b = await r.read("eth_getBlockByNumber", []);
      return { block: parseInt(b.number, 16), time: new Date(parseInt(b.timestamp, 16) * 1000).toISOString(), baseFeeGwei: units(big(b.baseFeePerGas || "0x0"), 9, 4), txs: (b.transactions || []).length };
    },
  },
  "token.meta": {
    title: "Token metadata", about: "Name, symbol, decimals and total supply of an ERC-20.",
    inputs: { token: "address" },
    async run(r, { token }) {
      need(isAddr(token), "token must be an address");
      const m = await tokenMeta(r, token);
      need(m, "that address does not answer totalSupply(): not an ERC-20");
      return m;
    },
  },
  "token.balance": {
    title: "Token balance", about: "How much of a token one address holds, and its share of supply.",
    inputs: { token: "address", holder: "address" },
    async run(r, { token, holder }) {
      need(isAddr(token) && isAddr(holder), "token and holder must be addresses");
      const m = await tokenMeta(r, token); need(m, "not an ERC-20");
      const bal = await balanceOf(r, token, holder), sup = BigInt(m.raw.totalSupply);
      return { token, symbol: m.symbol, holder, balance: units(bal ?? 0n, m.decimals), shareOfSupplyPct: sup ? Number((bal ?? 0n) * 1000000n / sup) / 10000 : 0 };
    },
  },
  "token.burned": {
    title: "Burned supply", about: "Tokens sitting at the dead address and the zero address.",
    inputs: { token: "address" },
    async run(r, { token }) {
      need(isAddr(token), "token must be an address");
      const m = await tokenMeta(r, token); need(m, "not an ERC-20");
      const [d, z] = await Promise.all(DEAD.map((a) => balanceOf(r, token, a)));
      const burned = (d ?? 0n) + (z ?? 0n), sup = BigInt(m.raw.totalSupply);
      return { token, symbol: m.symbol, burned: units(burned, m.decimals), burnedPct: sup ? Number(burned * 1000000n / sup) / 10000 : 0, dead: units(d ?? 0n, m.decimals), zero: units(z ?? 0n, m.decimals) };
    },
  },
  "contract.probe": {
    title: "Contract probe", about: "Is it a contract, is it an upgradeable proxy, who owns it.",
    inputs: { address: "address" },
    async run(r, { address }) {
      need(isAddr(address), "address must be an address");
      const code = await r.read("eth_getCode", [address]);
      const size = code && code !== "0x" ? (code.length - 2) / 2 : 0;
      if (!size) return { address, contract: false, codeBytes: 0, proxy: false, implementation: null, admin: null, owner: null };
      const [impl, admin, beacon] = await Promise.all([r.read("eth_getStorageAt", [address, SLOT.impl]), r.read("eth_getStorageAt", [address, SLOT.admin]), r.read("eth_getStorageAt", [address, SLOT.beacon])]);
      let implA = toAddr(word(impl)); const adminA = toAddr(word(admin)), beaconA = toAddr(word(beacon));
      if (zeroAddr(implA) && !zeroAddr(beaconA)) { const bi = await tryCall(r, beaconA, "0x5c60da1b"); if (bi && bi.length >= 66) implA = toAddr(word(bi)); } // beacon.implementation()
      const own = await tryCall(r, address, SEL.owner);
      const owner = own && own.length >= 66 ? toAddr(word(own)) : null;
      return { address, contract: true, codeBytes: size, proxy: !zeroAddr(implA) || !zeroAddr(beaconA), implementation: zeroAddr(implA) ? null : implA, beacon: zeroAddr(beaconA) ? null : beaconA, admin: zeroAddr(adminA) ? null : adminA, owner, ownerRenounced: owner ? zeroAddr(owner) : null };
    },
  },
  "wallet.native": {
    title: "Wallet", about: "HYPE balance, transaction count and whether the address is a contract.",
    inputs: { address: "address" },
    async run(r, { address }) {
      need(isAddr(address), "address must be an address");
      const [bal, nonce, code] = await Promise.all([r.read("eth_getBalance", [address]), r.read("eth_getTransactionCount", [address]), r.read("eth_getCode", [address])]);
      return { address, hype: units(big(bal), 18), txCount: parseInt(nonce, 16), contract: !!code && code !== "0x" };
    },
  },
  "wallet.usdc": {
    title: "USDC balance", about: "The address's USDC, the canonical dollar on Elysium.",
    inputs: { address: "address" },
    async run(r, { address }) {
      need(isAddr(address), "address must be an address");
      const b = await balanceOf(r, STABLE.address, address);
      return { address, usdc: units(b ?? 0n, 6, 6) };
    },
  },
  "tx.decode": {
    title: "Transaction decode", about: "Status, gas, and every ERC-20 transfer inside a transaction.",
    inputs: { tx: "txhash" },
    async run(r, { tx }) {
      need(isTx(tx), "tx must be a transaction hash");
      const rc = await r.read("eth_getTransactionReceipt", [tx]);
      need(rc, "transaction not found (or not mined yet)");
      const t = await r.read("eth_getTransactionByHash", [tx]);
      const transfers = [];
      const metas = {};
      for (const l of rc.logs || []) {
        if (l.topics?.[0] !== TRANSFER || l.topics.length !== 3) continue;
        const tok = l.address;
        if (!(tok in metas)) metas[tok] = await tokenMeta(r, tok);
        const m = metas[tok];
        transfers.push({ token: tok, symbol: m?.symbol ?? null, from: toAddr(l.topics[1]), to: toAddr(l.topics[2]), amount: m ? units(big(l.data), m.decimals) : big(l.data).toString(), toDead: DEAD.some((d) => d.toLowerCase() === toAddr(l.topics[2]).toLowerCase()) });
      }
      return { tx, status: rc.status === "0x1" ? "success" : "reverted", block: parseInt(rc.blockNumber, 16), from: rc.from, to: rc.to, value: units(big(t?.value || "0x0"), 18), gasUsed: parseInt(rc.gasUsed, 16), transfers };
    },
  },
};

export const skillList = () => Object.entries(SKILLS).map(([id, s]) => ({ id, title: s.title, about: s.about, inputs: s.inputs }));
