// Public usage statistics for the landing page (GET /api/stats).
//
// Two kinds of numbers:
//  1. From the notary store (always correct, nothing extra to save):
//     anchored hashes, transactions, pending queue, recent batches.
//  2. Request counters (submits, checks, proof downloads, MCP calls, paid anchors).
//     Kept in memory and saved to <DATA_DIR>/stats.json every 30 s.
//  3. Outside numbers: npm / PyPI downloads, GitHub stars (cached 15 min).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const EXTERNAL_TTL_MS = 15 * 60 * 1000;
const STATS_TTL_MS = 30 * 1000;
const KEEP_DAYS = 120; // daily rows kept in stats.json
const MAX_USERS = 100_000; // cap for the all-time unique users list

const DAY_KEYS = ["nostrJobs", "x402Paid", "hashesSubmitted", "checks", "proofDownloads", "mcpCalls", "mcpConnects", "agentConnects", "botConnects", "paidAnchors"];

// MCP clients that only look at the server (catalogs, crawlers, health checks).
const BOT_RE = /probe|scan|check|catalog|index|crawl|bot\b|bot\/|directory|registry|snapshot|review|grader|observer|collector|scout|status|monitor|watch|health|uptime|inspector|test|validator|explore|verify|glama|beat\b|mcpbeat|publicmcps|sonda|\.(com|cloud|ai|io|dev)\b/i;
export const isBotClient = (name) => BOT_RE.test(String(name || ""));

export function createStats({ dataDir = "", notary = null, repo = "yordank/BTCNotar", npmPackages = ["btcnotar", "btcnotar-mcp"], pypiPackage = "btcnotar" } = {}) {
    const file = path.join(dataDir || "./.data", "stats.json");

    const counters = {
        since: new Date().toISOString(),
        hashesSubmitted: 0, // via /api/notary/hash(es)
        checks: 0, // /api/notary/verify + /api/notary/proof
        proofDownloads: 0, // /api/notary/prooffile
        mcpCalls: 0, // POST /mcp (tools/call only)
        paidAnchors: 0, // /api/opreturn (Lightning)
        lnInvoices: 0, // /api/ln/invoice
        mcpConnects: 0, // POST /mcp "initialize" (an agent connected)
        agentConnects: 0, // initialize from a client that is not a known bot
        botConnects: 0, // initialize from catalogs / crawlers / health checks
        toolCalls: {}, // tool name -> calls
        callsByClient: {}, // client name -> tool calls
        toolUsers: {}, // user id -> { first, last, days, calls, client } (users who called a tool)
        recent: [], // last events for the live feed: { at, kind, text, n }
        lastActivityAt: null,
        mcpClients: {}, // client name (Claude, Cursor, ...) -> connects
        daily: {}, // "YYYY-MM-DD" -> { <DAY_KEYS>, mcpClients: {}, users: [ids] }
        users: [], // all-time unique users (salted hash of IP, 12 hex chars)
        salt: "",
    };

    try {
        Object.assign(counters, JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
        /* first start */
    }

    if (!counters.salt) counters.salt = crypto.randomBytes(16).toString("hex");
    const userSet = new Set(counters.users);

    // Clean old records: bot tool calls were counted as real use before.
    for (const [id, u] of Object.entries(counters.toolUsers || {})) if (isBotClient(u.client)) delete counters.toolUsers[id];
    for (const map of [counters.toolCalls, ...Object.values(counters.daily || {}).map((d) => d.toolCalls || {})]) {
        for (const k of Object.keys(map || {})) if (k.startsWith("__")) delete map[k];
    }
    for (const map of [counters.callsByClient, ...Object.values(counters.daily || {}).map((d) => d.callsByClient || {})]) {
        for (const k of Object.keys(map || {})) if (isBotClient(k)) delete map[k];
    }

    // A user = salted hash of the IP. The IP itself is never saved.
    function userId(req) {
        const ip = String(req.ip || req.socket?.remoteAddress || "");
        return crypto.createHash("sha256").update(counters.salt + ip).digest("hex").slice(0, 12);
    }

    function today() {
        return new Date().toISOString().slice(0, 10);
    }

    function dayRow(day = today()) {
        if (!counters.daily[day]) {
            counters.daily[day] = { mcpClients: {}, users: [] };
            for (const k of DAY_KEYS) counters.daily[day][k] = 0;
            // drop old days
            const days = Object.keys(counters.daily).sort();
            while (days.length > KEEP_DAYS) delete counters.daily[days.shift()];
        }
        return counters.daily[day];
    }

    function seeUser(req) {
        const id = userId(req);
        const row = dayRow();
        if (!row.users.includes(id)) row.users.push(id);
        if (!userSet.has(id) && userSet.size < MAX_USERS) {
            userSet.add(id);
            counters.users.push(id);
        }
    }

    function clientName(req) {
        const raw = req.body?.params?.clientInfo?.name;
        return String(raw || "unknown").slice(0, 60);
    }

    let dirty = false;
    const timer = setInterval(() => {
        if (!dirty) return;
        dirty = false;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(counters, null, 2));
        } catch (e) {
            console.error("[stats] save failed:", e?.message || e);
        }
    }, 30_000);
    timer.unref?.();

    function bump(key, n = 1) {
        counters[key] = (counters[key] || 0) + n;
        if (DAY_KEYS.includes(key)) {
            const row = dayRow();
            row[key] = (row[key] || 0) + n;
        }
        dirty = true;
    }

    // The remote server is stateless: remember the client name per user from "initialize".
    const lastClient = new Map();

    function toolCall(req) {
        const id = userId(req);
        const day = today();
        const tool = String(req.body?.params?.name || "unknown").slice(0, 40);
        const client = lastClient.get(id) || "unknown";
        // Catalog bots sometimes call a fake tool to test the server: not real use.
        if (isBotClient(client) || tool.startsWith("__")) return;
        const row = dayRow(day);
        counters.toolCalls[tool] = (counters.toolCalls[tool] || 0) + 1;
        counters.callsByClient[client] = (counters.callsByClient[client] || 0) + 1;
        row.toolCalls ||= {};
        row.toolCalls[tool] = (row.toolCalls[tool] || 0) + 1;
        row.callsByClient ||= {};
        row.callsByClient[client] = (row.callsByClient[client] || 0) + 1;
        row.toolUsers ||= [];
        if (!row.toolUsers.includes(id)) row.toolUsers.push(id);
        let u = counters.toolUsers[id];
        if (!u) {
            if (Object.keys(counters.toolUsers).length >= MAX_USERS) return;
            u = counters.toolUsers[id] = { first: day, last: day, days: 1, calls: 0, client };
        } else if (u.last !== day) {
            u.days++;
            u.last = day;
        }
        u.calls++;
        if (client !== "unknown") u.client = client;
        event("agent", `AI agent${client !== "unknown" ? ` (${client.slice(0, 30)})` : ""} called ${tool}`);
        dirty = true;
    }

    // Live feed. The same event again within 10 minutes is merged (n++).
    function event(kind, text, n = 1) {
        const now = new Date().toISOString();
        counters.lastActivityAt = now;
        const last = counters.recent[0];
        if (last && last.kind === kind && last.text === text && Date.now() - Date.parse(last.at) < 10 * 60_000) {
            last.n += n;
            last.at = now;
        } else {
            counters.recent.unshift({ at: now, kind, text, n });
            counters.recent.length = Math.min(counters.recent.length, 30);
        }
        dirty = true;
    }

    function bumpClient(name) {
        counters.mcpClients[name] = (counters.mcpClients[name] || 0) + 1;
        const row = dayRow();
        row.mcpClients[name] = (row.mcpClients[name] || 0) + 1;
        dirty = true;
    }

    // Express middleware: count successful requests by route.
    function middleware(req, res, next) {
        res.on("finish", () => {
            if (res.statusCode >= 400) return;
            const p = req.path;
            const isMcp = req.method === "POST" && p === "/mcp";
            if (isMcp && req.body?.method === "initialize") {
                const name = clientName(req);
                bump("mcpConnects");
                const bot = isBotClient(name);
                bump(bot ? "botConnects" : "agentConnects");
                event(bot ? "catalog" : "connect", bot ? "AI catalog scanned the MCP server" : `AI client connected${name !== "unknown" ? ` (${name.slice(0, 30)})` : ""}`);
                bumpClient(name);
                lastClient.set(userId(req), name);
                if (lastClient.size > 20_000) lastClient.delete(lastClient.keys().next().value);
            }
            if (isMcp && req.body?.method === "tools/call") toolCall(req);
            if (p === "/mcp" || p.startsWith("/api/notary/") || p === "/api/opreturn") {
                if (req.method === "POST" || req.method === "GET") seeUser(req);
            }
            if (req.method === "POST" && p === "/x402/notarize") {
                const n = Array.isArray(req.body?.hashes) ? req.body.hashes.length : 1;
                bump("hashesSubmitted", n);
                bump("x402Paid");
                event("agent", "AI agent paid via x402 and notarized", n);
            } else if (req.method === "POST" && p === "/api/notary/hash") {
                bump("hashesSubmitted");
                event("hash", "hash queued for Bitcoin");
            } else if (req.method === "POST" && p === "/api/notary/hashes") {
                const n = Array.isArray(req.body?.hashes) ? req.body.hashes.length : 1;
                bump("hashesSubmitted", n);
                event("hash", "hash queued for Bitcoin", n);
            } else if (p.startsWith("/api/notary/verify/") || p.startsWith("/api/notary/proof/")) {
                bump("checks");
                event("check", "proof checked");
            } else if (p.startsWith("/api/notary/prooffile/")) {
                bump("proofDownloads");
                event("proof", "proof file downloaded");
            }
            else if (req.method === "POST" && p === "/mcp" && req.body?.method === "tools/call") bump("mcpCalls");
            else if (req.method === "POST" && p === "/api/opreturn") bump("paidAnchors");
            else if (req.method === "POST" && p === "/api/ln/invoice") bump("lnInvoices");
        });
        next();
    }

    // ---------- outside numbers (npm, PyPI, GitHub) ----------
    let external = null;
    let externalAt = 0;

    async function getJson(url) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        try {
            const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "btcnotar-stats" } });
            return r.ok ? await r.json() : null;
        } catch {
            return null;
        } finally {
            clearTimeout(t);
        }
    }

    async function loadExternal() {
        if (external && Date.now() - externalAt < EXTERNAL_TTL_MS) return external;
        const today = new Date().toISOString().slice(0, 10);
        const npm = {};
        await Promise.all(
            npmPackages.map(async (name) => {
                const [week, total] = await Promise.all([
                    getJson(`https://api.npmjs.org/downloads/point/last-week/${name}`),
                    getJson(`https://api.npmjs.org/downloads/point/2025-01-01:${today}/${name}`),
                ]);
                npm[name] = { lastWeek: week?.downloads ?? null, total: total?.downloads ?? null };
            })
        );
        const [pypi, gh] = await Promise.all([getJson(`https://pypistats.org/api/packages/${pypiPackage}/recent`), getJson(`https://api.github.com/repos/${repo}`)]);
        external = {
            npm,
            pypi: { lastMonth: pypi?.data?.last_month ?? null, lastWeek: pypi?.data?.last_week ?? null },
            github: { stars: gh?.stargazers_count ?? null, forks: gh?.forks_count ?? null },
        };
        externalAt = Date.now();
        return external;
    }

    // ---------- store numbers ----------
    // Batches not yet in a block: ask the chain at most every 2 minutes per batch.
    const lastRefresh = new Map();
    async function refreshUnconfirmed(batches) {
        const todo = batches.filter((b) => b.txid && !b.blockHeight && Date.now() - (lastRefresh.get(b.batchId) || 0) > 120_000).slice(0, 5);
        await Promise.all(
            todo.map(async (b) => {
                lastRefresh.set(b.batchId, Date.now());
                try {
                    const fresh = await notary.refreshStatus(b.batchId);
                    if (fresh) Object.assign(b, fresh);
                } catch {
                    /* chain API down: try again later */
                }
            })
        );
    }

    async function loadChain() {
        if (!notary) return null;
        const batches = (await notary.store.listBatches()).filter((b) => b.status !== "signed");
        await refreshUnconfirmed(batches);
        batches.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        const anchoredHashes = batches.reduce((s, b) => s + (b.hashes?.length || 0), 0);
        const confirmed = batches.filter((b) => b.status === "confirmed" || b.blockHeight).length;
        return {
            network: notary.networkName || "mainnet",
            anchoredHashes,
            transactions: batches.length,
            confirmedTransactions: confirmed,
            largestBatch: batches.reduce((m, b) => Math.max(m, b.hashes?.length || 0), 0),
            firstAnchorAt: batches.length ? batches[batches.length - 1].createdAt : null,
            pendingHashes: await notary.pendingCount(),
            nextSettleAt: await notary.nextSettleAt().catch(() => null),
            recent: batches.slice(0, 8).map((b) => ({
                txid: b.txid,
                hashes: b.hashes?.length || 0,
                createdAt: b.createdAt,
                blockHeight: b.blockHeight ?? null,
            })),
        };
    }

    // What /api/stats shows: counts only (no user ids, no salt).
    function publicUsage() {
        const { daily, users, salt, toolUsers, recent, ...totals } = counters;
        const names = Object.keys(counters.mcpClients);
        const tu = Object.values(toolUsers);
        const days = Object.keys(daily).sort().reverse().slice(0, 30);
        return {
            ...totals,
            mcpClients: { ...counters.mcpClients },
            uniqueUsers: userSet.size,
            catalogs: names.filter(isBotClient).length, // AI catalogs / indexes that found the server
            aiClients: names.filter((n) => !isBotClient(n) && n !== "unknown").length, // other MCP clients
            recent: recent.map((e) => ({ ...e })),
            // Real use = someone called a tool (not only connected).
            real: {
                users: tu.length, // users who called at least one tool
                returningUsers: tu.filter((u) => u.days >= 2).length, // called tools on 2+ different days
                toolCalls: { ...counters.toolCalls },
                byClient: { ...counters.callsByClient },
                topUsers: tu
                    .sort((x, y) => y.calls - x.calls)
                    .slice(0, 10)
                    .map((u) => ({ client: u.client, calls: u.calls, days: u.days, first: u.first, last: u.last })),
            },
            daily: days.map((d) => {
                const { users: u, mcpClients, toolUsers: tus, toolCalls, callsByClient, ...nums } = daily[d];
                return {
                    date: d,
                    ...nums,
                    users: u.length,
                    realUsers: (tus || []).length,
                    toolCalls: { ...(toolCalls || {}) },
                    callsByClient: { ...(callsByClient || {}) },
                    mcpClients: { ...mcpClients },
                };
            }),
        };
    }

    let cached = null;
    let cachedAt = 0;

    async function snapshot() {
        if (cached && Date.now() - cachedAt < STATS_TTL_MS) return cached;
        const [chain, ext] = await Promise.all([loadChain().catch(() => null), loadExternal().catch(() => null)]);
        cached = { updatedAt: new Date().toISOString(), chain, usage: publicUsage(), ...(ext || {}) };
        cachedAt = Date.now();
        return cached;
    }

    // GET /api/stats
    async function handler(req, res) {
        try {
            res.set("Cache-Control", "public, max-age=30");
            res.json(await snapshot());
        } catch (e) {
            res.status(500).json({ error: e?.message || String(e) });
        }
    }

    return { middleware, handler, bump, snapshot, event };
}
