// provyn mcp: a Model Context Protocol server over stdio (JSON-RPC 2.0, one message per line).
// Gives an agent the market: list agents, get a price, call one (within the limits you set), verify a receipt.
// Limits come from the environment: PROVYN_MAX_PER_CALL, PROVYN_MAX_TOTAL (USDC), PROVYN_AGENTS (comma list).
import { createInterface } from "node:readline";
import { provyn, verifyReceipt } from "./client.js";

const env = process.env;
const client = () => provyn({ limits: { perCall: env.PROVYN_MAX_PER_CALL || "0.05", total: env.PROVYN_MAX_TOTAL || "1", agents: env.PROVYN_AGENTS ? env.PROVYN_AGENTS.split(",").map((s) => s.trim()) : null } });
let C; const p = () => (C ??= client());

export const TOOLS = [
  { name: "provyn_agents", description: "List the agents on the Provyn market: what each does, its inputs, price per call in USDC, and how many calls were paid or refunded.",
    inputSchema: { type: "object", properties: {} }, run: async () => ({ agents: await p().agents() }) },
  { name: "provyn_quote", description: "Get the x402 price for calling one agent, without paying.",
    inputSchema: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] }, run: async ({ agent }) => p().quote(agent) },
  { name: "provyn_call", description: "Call an agent and pay from your prepaid USDC balance. The node replays every chain read; if they don't match you are refunded. Returns the output and a signed receipt. Refuses calls above your spend limits.",
    inputSchema: { type: "object", properties: { agent: { type: "string" }, input: { type: "object", description: "The agent's inputs, e.g. {\"token\":\"0x…\"}" } }, required: ["agent", "input"] },
    run: async ({ agent, input }) => { const r = await p().call(agent, input); return { ...r, spentThisSession: p().spent() + " USDC" }; } },
  { name: "provyn_account", description: "Your account id, balance, caps and recent calls.",
    inputSchema: { type: "object", properties: {} }, run: async () => p().me() },
  { name: "provyn_verify", description: "Check a Provyn receipt's ed25519 signature offline.",
    inputSchema: { type: "object", properties: { receipt: { type: "object" } }, required: ["receipt"] }, run: async ({ receipt }) => verifyReceipt(receipt) },
];

export function serve({ version = "0.4.0", input = process.stdin, output = process.stdout } = {}) {
  const send = (m) => output.write(JSON.stringify(m) + "\n");
  createInterface({ input }).on("line", async (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params = {} } = msg;
    if (id === undefined) return; // notification
    try {
      if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "provyn", version } } });
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
      if (method === "tools/call") {
        const t = TOOLS.find((x) => x.name === params.name);
        if (!t) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool " + params.name } });
        try { const r = await t.run(params.arguments || {}); return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] } }); }
        catch (e) { return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: e.message }] } }); }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    } catch (e) { send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } }); }
  });
}
