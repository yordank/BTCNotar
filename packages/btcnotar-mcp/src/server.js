import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
    BTCNotarClient,
    MempoolProvider,
    sha256Hex,
    sha256File,
    verifyProofFile,
    writeProofFile,
    DEFAULT_SERVER_URL,
} from "btcnotar/client";

export const VERSION = "0.3.0";

const HEX64 = /^[0-9a-fA-F]{64}$/;

/** Client from env: BTCNOTAR_SERVER, BTCNOTAR_NETWORK, BTCNOTAR_MEMPOOL_API. */
export function clientFromEnv(env = process.env) {
    const network = env.BTCNOTAR_NETWORK || "mainnet";
    const provider = env.BTCNOTAR_MEMPOOL_API ? new MempoolProvider({ network, apiBase: env.BTCNOTAR_MEMPOOL_API }) : undefined;
    return new BTCNotarClient({ serverUrl: env.BTCNOTAR_SERVER || DEFAULT_SERVER_URL, network, provider });
}

/** Chain API for verify_proof_file. Default: none = mempool.space for the network in the proof file. */
export function proofProviderFromEnv(env = process.env) {
    if (!env.BTCNOTAR_MEMPOOL_API) return undefined;
    return new MempoolProvider({ network: env.BTCNOTAR_NETWORK || "mainnet", apiBase: env.BTCNOTAR_MEMPOOL_API });
}

// One document: a text, a SHA-256 hash, or a file path.
const target = {
    text: z.string().optional().describe("Text to notarize (hashed with SHA-256 as UTF-8). The text itself is never sent."),
    hash: z.string().optional().describe("SHA-256 hash, 64 hex characters."),
    file: z.string().optional().describe("Path to a file. Hashed locally; the file is never uploaded. Use an absolute path."),
};

function abs(p) {
    return path.resolve(p);
}

async function hashOf({ text, hash, file }) {
    const given = [text !== undefined, hash !== undefined, file !== undefined].filter(Boolean).length;
    if (given !== 1) throw new Error("give exactly one of: text, hash, file");
    if (hash !== undefined) {
        if (!HEX64.test(hash.trim())) throw new Error("hash must be 64 hex characters (SHA-256)");
        return hash.trim().toLowerCase();
    }
    if (file !== undefined) return sha256File(abs(file));
    return sha256Hex(text);
}

function ok(summary, data) {
    return {
        content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
    };
}

function fail(err) {
    return { isError: true, content: [{ type: "text", text: `Error: ${err?.message || err}` }] };
}

const txUrl = (network, txid) => (network === "mainnet" ? `https://mempool.space/tx/${txid}` : `https://mempool.space/${network}/tx/${txid}`);

const NOSTR_REASONS = {
    "bad-stamp": "this is not a valid Nostr stamp",
    "document-hash-mismatch": "the document was changed, or it is another file",
    "wrong-event-kind": "the Nostr event is not a BTCNotar timestamp",
    "bad-nostr-signature": "the Nostr signature is wrong (changed or fake)",
    "root-not-in-event": "the Nostr event does not contain this Merkle root",
    "merkle-proof-mismatch": "the proof does not match this hash",
    "unknown-signer": "it is not signed by this BTCNotar server's key",
};

// A checked Nostr stamp (level "nostr") in words.
function explainNostr(v) {
    if (!v.valid) return `Fast timestamp NOT valid: ${NOSTR_REASONS[v.reason] || v.reason}.`;
    const where = v.relays?.length ? `published on ${v.relays.length} Nostr relay(s)` : "not on any Nostr relay yet";
    return `Fast timestamp: the document existed at ${v.date}. Signed by the BTCNotar Nostr key ${v.pubkey} and ${where}. This is not a Bitcoin proof yet: it trusts BTCNotar's key and the relays.`;
}

// Short Nostr info of a pending hash ({ status: "stamped" | "pending", ... }) in words.
function nostrLine(nostr, proofTool) {
    if (nostr?.status === "stamped") return ` Fast timestamp already on Nostr since ${nostr.date}: '${proofTool}' gives it now.`;
    if (nostr?.status === "pending") return ` Fast timestamp on Nostr at about ${nostr.expectedAt}.`;
    return "";
}

function explain(r, network, proofTool = "get_proof") {
    if (r.level === "nostr") return explainNostr(r);
    const also = r.nostr?.valid ? ` Also on Nostr since ${r.nostr.date}.` : "";
    if (r.valid && r.confirmed) return `On the Bitcoin blockchain since block ${r.blockHeight} (${r.date}). The document existed before this time.${also} ${txUrl(network, r.txid)}`;
    if (r.valid) return `Transaction sent, waiting for a block (about 10 minutes).${also} ${txUrl(network, r.txid)}`;
    const reasons = {
        pending: `In the queue. It will be written to Bitcoin at ${r.nextSettleAt ?? "the next settlement"} (about every hour). Check again after that.${nostrLine(r.nostr, proofTool)}`,
        "unknown-hash": "Not notarized yet. Use the notarize tool first.",
        "no-proof-found": "No proof found.",
        "merkle-proof-mismatch": "INVALID: the proof does not match this hash.",
        "transaction-not-found": "INVALID: the transaction is not on the blockchain.",
        "on-chain-data-mismatch": "INVALID: the transaction does not contain this proof.",
        "document-hash-mismatch": "INVALID: the document was changed, or it is another file.",
    };
    return reasons[r.reason] || `Not valid: ${r.reason}`;
}

function queuedText(r) {
    if (r.status === "anchored") return `Already notarized (tx ${r.txid}). Use 'check' to verify.`;
    const fast = r.nostr?.status === "stamped" ? ` Fast timestamp on Nostr since ${r.nostr.date}.` : r.nostr?.status === "pending" ? ` Fast timestamp on Nostr at about ${r.nostr.expectedAt}.` : "";
    return `Queued.${fast} It will be written to Bitcoin at ${r.nextSettleAt ?? "the next settlement"}.`;
}

// Bitcoin proof file; before Bitcoin, the fast Nostr stamp. Throws the Bitcoin error if there is no stamp.
async function bestProof(client, h) {
    try {
        return await client.downloadProof(h);
    } catch (e) {
        if (!/not anchored yet/.test(e?.message || "") || typeof client.getNostrStamp !== "function") throw e;
        const s = await client.getNostrStamp(h).catch(() => null);
        if (s?.format) return s;
        if (s?.status === "pending") throw new Error(`${e.message}. The fast Nostr timestamp comes at about ${s.expectedAt}: try again after that.`);
        throw e;
    }
}

const FAST_NOTE =
    "Within about 1 minute the hash also gets a fast timestamp: its Merkle root is signed by BTCNotar and published on Nostr. " +
    "That is quick but trusts BTCNotar's key; the Bitcoin proof (about 1 hour) needs no trust.";

// ---------- now: current time + latest Bitcoin block ----------
const tipCache = new Map(); // apiBase -> { at, tip }

function mempoolApi(network, env = process.env) {
    if (env.BTCNOTAR_MEMPOOL_API) return env.BTCNOTAR_MEMPOOL_API.replace(/\/+$/, "");
    return network === "mainnet" ? "https://mempool.space/api" : `https://mempool.space/${network}/api`;
}

async function getText(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.text();
}

/** Latest Bitcoin block { height, hash, time }. Cached for 30 s. */
export async function bitcoinTip(apiBase) {
    const c = tipCache.get(apiBase);
    if (c && Date.now() - c.at < 30_000) return c.tip;
    const hash = (await getText(`${apiBase}/blocks/tip/hash`)).trim();
    const block = JSON.parse(await getText(`${apiBase}/block/${hash}`));
    const tip = { height: block.height, hash, time: block.timestamp };
    tipCache.set(apiBase, { at: Date.now(), tip });
    return tip;
}

const NOW_DESCRIPTION =
    "Get the current date and time (UTC), plus the latest Bitcoin block (height, hash, time). " +
    "Use it when you need today's date or the current time, or a time reference that cannot be faked: " +
    "anything that contains this block hash was made after that block.";

function registerNow(server, network) {
    server.registerTool(
        "now",
        {
            title: "Current time + Bitcoin block",
            description: NOW_DESCRIPTION,
            inputSchema: {},
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async () => {
            const d = new Date();
            const out = {
                utc: d.toISOString(),
                date: d.toISOString().slice(0, 10),
                weekday: d.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }),
                unix: Math.floor(d.getTime() / 1000),
                bitcoin: null,
            };
            try {
                const tip = await bitcoinTip(mempoolApi(network));
                out.bitcoin = {
                    network,
                    height: tip.height,
                    hash: tip.hash,
                    blockTime: new Date(tip.time * 1000).toISOString(),
                    url: network === "mainnet" ? `https://mempool.space/block/${tip.hash}` : `https://mempool.space/${network}/block/${tip.hash}`,
                };
            } catch (e) {
                out.bitcoinError = String(e?.message || e);
            }
            const blk = out.bitcoin ? ` Latest Bitcoin block: ${out.bitcoin.height} (${out.bitcoin.blockTime}).` : "";
            return ok(`Now: ${out.utc} (${out.weekday}).${blk}`, out);
        }
    );
}

/**
 * Build the MCP server. `client` can be injected for tests.
 */
export function createServer({ client = clientFromEnv(), proofProvider = proofProviderFromEnv() } = {}) {
    const server = new McpServer(
        { name: "btcnotar", version: VERSION },
        {
            instructions:
                "btcnotar proves that a text or file existed at a certain time, using the Bitcoin blockchain. " +
                "Free, no key needed. Only the SHA-256 hash leaves this computer. " +
                "Flow: notarize -> after about 1 minute save_proof gives a fast timestamp (signed on Nostr) -> " +
                "after about 1 hour check -> save_proof again for the Bitcoin proof (keep the .btcnotar.json file next to the document). " +
                "verify_proof_file checks a saved proof without any btcnotar server.",
        }
    );

    server.registerTool(
        "hash",
        {
            title: "SHA-256 hash",
            description: "Compute the SHA-256 hash of a text or a file. Nothing is sent anywhere.",
            inputSchema: { text: target.text, file: target.file },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                return ok(`SHA-256: ${h}`, { hash: h });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "notarize",
        {
            title: "Notarize on Bitcoin",
            description:
                "Notarize a text, a file or a SHA-256 hash on the Bitcoin blockchain for free. Only the hash is sent. " +
                "Use it when the user wants proof that a text, file, idea, contract or piece of code existed at this time, " +
                "proof of authorship before sharing or publishing, or a record of an action that cannot be changed later. " +
                "Returns status 'pending' and nextSettleAt (about 1 hour). Use 'check' after that time, then 'save_proof'. " +
                FAST_NOTE,
            inputSchema: target,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                const r = await client.submit(h);
                return ok(queuedText(r), { ...r, hash: h, ...(args.file ? { file: abs(args.file) } : {}) });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "notarize_many",
        {
            title: "Notarize many on Bitcoin",
            description:
                "Notarize many texts, files or hashes in one call (all go into the same Bitcoin transaction). " +
                "Returns one result per item, in the same order.",
            inputSchema: {
                texts: z.array(z.string()).optional().describe("Texts to notarize."),
                hashes: z.array(z.string()).optional().describe("SHA-256 hashes (64 hex)."),
                files: z.array(z.string()).optional().describe("File paths (absolute). Hashed locally."),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ texts = [], hashes = [], files = [] }) => {
            try {
                const items = [
                    ...texts.map((t) => ({ text: t, hash: sha256Hex(t) })),
                    ...hashes.map((h) => ({ hash: h })),
                    ...(await Promise.all(files.map(async (f) => ({ file: abs(f), hash: await sha256File(abs(f)) })))),
                ];
                if (!items.length) throw new Error("give texts, hashes or files");
                if (items.length > 1000) throw new Error("max 1000 items per call");
                const res = await client.submitMany(items.map((i) => i.hash));
                const out = items.map((item, i) => ({ ...item, ...res[i] }));
                const bad = out.filter((o) => o.error).length;
                return ok(`Sent ${out.length - bad} of ${out.length}.${bad ? ` ${bad} failed (see "error").` : ""}`, out);
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "check",
        {
            title: "Check on Bitcoin",
            description:
                "Check if a text, file or hash is on the Bitcoin blockchain. The proof is verified against the blockchain itself, " +
                "not trusted from the server. Returns block height and date when valid.",
            inputSchema: target,
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                const r = await client.verify(h);
                return ok(explain(r, client.network, "save_proof"), { hash: h, ...r });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "save_proof",
        {
            title: "Save proof file",
            description:
                "Save the proof as a JSON file (.btcnotar.json). With this file the document can be verified later even without " +
                "any btcnotar server. Default location: next to the file (<file>.btcnotar.json), else <hash>.btcnotar.json. " +
                "Before the hash is in Bitcoin it saves the fast Nostr timestamp (about 1 minute after notarize); " +
                "call it again after the Bitcoin batch to replace it with the Bitcoin proof.",
            inputSchema: {
                ...target,
                out: z.string().optional().describe("Where to save the proof file (absolute path)."),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ out, ...args }) => {
            try {
                const h = await hashOf(args);
                const target = abs(out || (args.file ? `${args.file}.btcnotar.json` : `${h}.btcnotar.json`));
                const pf = await bestProof(client, h);
                writeProofFile(target, pf);
                if (pf.format === "btcnotar-nostr") {
                    return ok(
                        `Fast proof (Nostr, signed at ${pf.date}) saved to ${target}. Not in Bitcoin yet: run save_proof again after the Bitcoin batch to replace it.`,
                        { path: target, proof: pf }
                    );
                }
                return ok(`Proof saved to ${target}. Keep it with the document.`, { path: target, proof: pf });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "verify_proof_file",
        {
            title: "Verify proof file",
            description:
                "Verify a saved .btcnotar.json proof file against the Bitcoin blockchain. No btcnotar server is used. " +
                "A fast Nostr timestamp file is checked offline (signature + Merkle path). " +
                "Give 'document' to also check that the proof belongs to that file (not changed).",
            inputSchema: {
                proof_file: z.string().describe("Path to the .btcnotar.json proof file."),
                document: z.string().optional().describe("Path to the original document (optional)."),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async ({ proof_file, document }) => {
            try {
                const r = await verifyProofFile(abs(proof_file), {
                    file: document ? abs(document) : undefined,
                    provider: proofProvider,
                });
                return ok(explain(r, client.network, "save_proof"), r);
            } catch (e) {
                return fail(e);
            }
        }
    );

    registerNow(server, client.network || "mainnet");
    return server;
}

// ---------------------------------------------------------------------------
// Remote mode (HTTP, hosted on a btcnotar server). The server can't see the
// user's files, so there are no file paths: only texts and hashes. Proof files
// are returned as JSON (get_proof) and verified from JSON (verify_proof).
// ---------------------------------------------------------------------------

const remoteTarget = {
    text: target.text,
    hash: target.hash,
};

/**
 * MCP server for remote use. `client` must have: network, submit(hash),
 * submitMany(hashes), verify(hash), downloadProof(hash). Optional (fast Nostr timestamps):
 * getNostrStamp(hash) -> stamp | { status: "pending", expectedAt } | null, nostrPubkey() -> hex.
 * `proofProvider`: chain provider for verify_proof (default: mempool.space for the proof's network).
 */
export function createRemoteServer({ client, proofProvider } = {}) {
    if (!client) throw new Error("createRemoteServer needs a client");
    const server = new McpServer(
        { name: "btcnotar", version: VERSION },
        {
            instructions:
                "btcnotar proves that a text existed at a certain time, using the Bitcoin blockchain. Free. " +
                "Only the SHA-256 hash is stored. For a FILE: compute its SHA-256 on the user's side and pass 'hash' " +
                "(this remote server cannot read local files). " +
                "Flow: notarize -> after about 1 minute get_proof gives a fast timestamp (signed on Nostr) -> " +
                "after about 1 hour check -> get_proof again for the Bitcoin proof (give the JSON to the user to keep as <name>.btcnotar.json). " +
                "verify_proof checks such a JSON proof (Bitcoin or Nostr).",
        }
    );

    server.registerTool(
        "hash",
        {
            title: "SHA-256 hash",
            description: "Compute the SHA-256 hash of a text (UTF-8). For files, compute the hash locally instead.",
            inputSchema: { text: z.string().describe("Text to hash.") },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ text }) => ok(`SHA-256: ${sha256Hex(text)}`, { hash: sha256Hex(text) })
    );

    server.registerTool(
        "notarize",
        {
            title: "Notarize on Bitcoin",
            description:
                "Notarize a text or a SHA-256 hash on the Bitcoin blockchain for free. For a file, pass its SHA-256 as 'hash'. " +
                "Use it when the user wants proof that a text, file, idea, contract or piece of code existed at this time, " +
                "proof of authorship before sharing or publishing, or a record of an action that cannot be changed later. " +
                "Returns status 'pending' and nextSettleAt (about 1 hour). Use 'check' after that time, then 'get_proof'. " +
                FAST_NOTE,
            inputSchema: remoteTarget,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                const r = await client.submit(h);
                return ok(queuedText(r), { ...r, hash: h });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "notarize_many",
        {
            title: "Notarize many on Bitcoin",
            description: "Notarize many texts or hashes in one call (same Bitcoin transaction). One result per item, same order.",
            inputSchema: {
                texts: z.array(z.string()).optional().describe("Texts to notarize."),
                hashes: z.array(z.string()).optional().describe("SHA-256 hashes (64 hex)."),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ texts = [], hashes = [] }) => {
            try {
                const items = [...texts.map((t) => ({ text: t, hash: sha256Hex(t) })), ...hashes.map((h) => ({ hash: h }))];
                if (!items.length) throw new Error("give texts or hashes");
                if (items.length > 100) throw new Error("max 100 items per call");
                const res = await client.submitMany(items.map((i) => i.hash));
                const out = items.map((item, i) => ({ ...item, ...res[i] }));
                const bad = out.filter((o) => o.error).length;
                return ok(`Sent ${out.length - bad} of ${out.length}.${bad ? ` ${bad} failed (see "error").` : ""}`, out);
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "check",
        {
            title: "Check on Bitcoin",
            description:
                "Check if a text or hash is on the Bitcoin blockchain. The proof is verified against the blockchain. " +
                "Returns block height and date when valid.",
            inputSchema: remoteTarget,
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                const r = await client.verify(h);
                return ok(explain(r, client.network), { hash: h, ...r });
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "get_proof",
        {
            title: "Get proof file",
            description:
                "Get the proof as a JSON proof file (btcnotar-proof). Give it to the user to save as <document>.btcnotar.json " +
                "next to the document: with it the document can be verified later without any btcnotar server. " +
                "Before the hash is in Bitcoin it returns the fast Nostr timestamp (format btcnotar-nostr, about 1 minute after notarize); " +
                "call it again after the Bitcoin batch for the Bitcoin proof.",
            inputSchema: remoteTarget,
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
            try {
                const h = await hashOf(args);
                const pf = await bestProof(client, h);
                if (pf.format === "btcnotar-nostr") {
                    return ok(
                        `Fast proof (Nostr) for ${h}: signed at ${pf.date}. Not in Bitcoin yet: call get_proof again after the Bitcoin batch for the full proof. Save it as ${h}.btcnotar.json (or <document>.btcnotar.json).`,
                        pf
                    );
                }
                return ok(`Proof file for ${h}. Save it as ${h}.btcnotar.json (or <document>.btcnotar.json).`, pf);
            } catch (e) {
                return fail(e);
            }
        }
    );

    server.registerTool(
        "verify_proof",
        {
            title: "Verify proof",
            description:
                "Verify a btcnotar proof file (the JSON object) against the Bitcoin blockchain, or a fast Nostr timestamp " +
                "(format btcnotar-nostr: signature and Merkle path, checked offline). " +
                "Optionally give the document's text or SHA-256 hash to check that the proof belongs to it.",
            inputSchema: {
                proof: z.record(z.string(), z.any()).describe("The proof file JSON object (format: btcnotar-proof or btcnotar-nostr)."),
                text: z.string().optional().describe("The original text (optional)."),
                hash: z.string().optional().describe("SHA-256 of the original document (optional)."),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async ({ proof, text, hash }) => {
            try {
                const expected = text !== undefined ? sha256Hex(text) : hash;
                const nostrPubkey = (await client.nostrPubkey?.()) || undefined;
                const r = await verifyProofFile(proof, { hash: expected, provider: proofProvider, nostrPubkey });
                return ok(explain(r, proof.network || "mainnet"), r);
            } catch (e) {
                return fail(e);
            }
        }
    );

    registerNow(server, client.network || "mainnet");
    return server;
}
