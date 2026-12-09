// Discovery for AI agents and MCP clients.
//
//   GET /.well-known/mcp/server-card.json   MCP Server Card (SEP-1649 / SEP-2127 drafts)
//   GET /.well-known/mcp/server-cards.json  same card in a list (newer draft name)
//   GET /.well-known/mcp.json               same card (older draft name)
//
// The card is built from the real MCP server (tools/list), so it is always in sync.
// /llms.txt is a static file in public/.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createRemoteServer } from "btcnotar-mcp";

const NAME = "io.github.yordank/btcnotar"; // same as the official MCP Registry

// A backend that is never called: we only need the tool list.
const noBackend = {
    network: "mainnet",
    submit: async () => ({}),
    submitMany: async () => [],
    verify: async () => ({}),
    downloadProof: async () => ({}),
    getNostrStamp: async () => null,
    nostrPubkey: () => null,
};

async function readServer() {
    const server = createRemoteServer({ client: noBackend, proofProvider: null });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "server-card", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
        const { tools } = await client.listTools();
        return {
            version: client.getServerVersion()?.version || "",
            instructions: client.getInstructions?.() || "",
            tools: tools.map((t) => ({ name: t.name, title: t.title || t.annotations?.title, description: t.description, inputSchema: t.inputSchema })),
        };
    } finally {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
    }
}

export function mountDiscovery(app, { baseUrl }) {
    let info = null;

    async function card(req) {
        info ||= await readServer();
        const base = baseUrl(req);
        return {
            $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
            name: NAME,
            title: "BTCNotar",
            description: "Free Bitcoin timestamps for AI agents: notarize texts and file hashes on the Bitcoin blockchain and verify proofs. Only SHA-256 hashes are sent. No key, no account.",
            version: info.version,
            websiteUrl: "https://btcnotar.com",
            repository: { url: "https://github.com/yordank/BTCNotar", source: "github" },
            remotes: [{ type: "streamable-http", url: `${base}/mcp` }],
            authentication: { required: false, schemes: [] },
            capabilities: { tools: { listChanged: false } },
            instructions: info.instructions,
            tools: info.tools,
            llmsTxt: `${base}/llms.txt`,
        };
    }

    const send = (wrap) => async (req, res) => {
        try {
            const c = await card(req);
            res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" });
            res.json(wrap ? { serverCards: [c] } : c);
        } catch (e) {
            res.status(500).json({ error: e?.message || String(e) });
        }
    };

    app.get("/.well-known/mcp/server-card.json", send(false));
    app.get("/.well-known/mcp.json", send(false));
    app.get("/.well-known/mcp/server-cards.json", send(true));
}
