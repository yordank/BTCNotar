// End-to-end: the real web app with Nostr on, a fake relay and a fake mempool.space API.
// A queued hash gets a fast Nostr stamp within seconds (REST, MCP, library client),
// and after the Bitcoin batch the proof file carries that stamp.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import * as bitcoin from "bitcoinjs-lib";
import * as ecc from "tiny-secp256k1";
import { ECPairFactory } from "ecpair";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sha256Hex, verifyNostrStamp, BTCNotarClient, NOSTR_STAMP_KIND } from "btcnotar";
import { fakeMempool } from "./fake-mempool.js";

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ECPair = ECPairFactory(ecc);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mempool, relay, relayUrl, app, base, dataDir, client;
const relayEvents = [];

function listen(server) {
    return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
}

async function freePort() {
    const s = http.createServer();
    const port = await listen(s);
    await new Promise((r) => s.close(r));
    return port;
}

before(async () => {
    mempool = fakeMempool();
    const mempoolPort = await listen(mempool);

    // Fake relay: takes every EVENT, answers OK; subscriptions get nothing.
    relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    relay.on("connection", (s) =>
        s.on("message", (d) => {
            const m = JSON.parse(String(d));
            if (m[0] === "EVENT") {
                relayEvents.push(m[1]);
                s.send(JSON.stringify(["OK", m[1].id, true, ""]));
            }
            if (m[0] === "REQ") s.send(JSON.stringify(["EOSE", m[1]]));
        })
    );
    await new Promise((r) => relay.on("listening", r));
    relayUrl = `ws://127.0.0.1:${relay.address().port}`;

    const port = await freePort();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-webapp-nostr-"));
    const wif = ECPair.makeRandom({ network: bitcoin.networks.bitcoin, rng: (n) => crypto.randomBytes(n) }).toWIF();
    app = spawn(process.execPath, ["server.js"], {
        cwd: APP_DIR,
        env: {
            ...process.env,
            PORT: String(port),
            DATA_DIR: dataDir,
            OPRETURN_WIF_MAINNET: wif,
            NOTARY_MEMPOOL_API: `http://127.0.0.1:${mempoolPort}/api`,
            ADMIN_KEY: "test-admin",
            NOSTR_ENABLED: "1",
            NOSTR_RELAYS: relayUrl,
            NOSTR_SECRET_KEY: "42".repeat(32),
            NOSTR_STAMP_SEC: "2",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    app.stdout.on("data", (d) => (log += d));
    app.stderr.on("data", (d) => (log += d));
    await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("server did not start:\n" + log)), 20000);
        const check = () => {
            if (log.includes("Server running") && log.includes("fast timestamps on")) {
                clearTimeout(t);
                resolve();
            }
        };
        app.stdout.on("data", check);
        app.on("exit", (code) => reject(new Error(`server exited ${code}:\n${log}`)));
    });
    base = `http://127.0.0.1:${port}`;
    client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
});

after(async () => {
    await client?.close().catch(() => {});
    app?.kill();
    mempool?.close();
    relay?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(name, args) {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    const i = text.indexOf("\n\n");
    return { isError: !!r.isError, text, json: i >= 0 ? JSON.parse(text.slice(i + 2)) : null };
}

async function waitForStamp(h) {
    for (let i = 0; i < 40; i++) {
        const r = await fetch(`${base}/api/notary/nostr/${h}`);
        if (r.status === 200) return r.json();
        assert.equal(r.status, 202, `GET /api/notary/nostr: ${r.status}`);
        await sleep(250);
    }
    throw new Error("no Nostr stamp after 10 s");
}

test("fast timestamp: Nostr stamp in seconds, then a Bitcoin proof that carries it", async () => {
    const info = await (await fetch(`${base}/api/nostr`)).json();
    assert.deepEqual(info.stamps, { kind: NOSTR_STAMP_KIND, everySeconds: 2 });

    const h = sha256Hex("fast stamp e2e");
    const q = await (
        await fetch(`${base}/api/notary/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hashHex: h }) })
    ).json();
    assert.equal(q.status, "pending");
    assert.equal(q.nostr.status, "pending");
    assert.ok(q.nostr.expectedAt);

    const stamp = await waitForStamp(h);
    const v = verifyNostrStamp(stamp, { hash: h, pubkey: info.pubkey });
    assert.equal(v.valid, true, v.reason);
    assert.deepEqual(stamp.relays, [relayUrl]);
    assert.deepEqual(v.afterBlock, { height: 920001, hash: "b".repeat(64) });
    assert.ok(relayEvents.some((e) => e.id === stamp.event.id && e.kind === NOSTR_STAMP_KIND), "event reached the relay");

    // status answers carry the short Nostr info
    const st = await (await fetch(`${base}/api/notary/proof/${h}`)).json();
    assert.equal(st.nostr.status, "stamped");
    assert.equal(st.nostr.eventId, stamp.event.id);
    const ver = await (await fetch(`${base}/api/notary/verify/${h}`)).json();
    assert.equal(ver.reason, "pending");
    assert.equal(ver.nostr.status, "stamped");

    // library client
    const lib = new BTCNotarClient({ serverUrl: base });
    assert.equal((await lib.getNostrStamp(h)).event.id, stamp.event.id);
    assert.equal((await lib.verify(h)).nostr.status, "stamped");
    assert.equal(await lib.getNostrStamp(sha256Hex("never sent")), null);

    // MCP: check, get_proof (fast proof), verify_proof
    const c = await call("check", { hash: h });
    assert.match(c.text, /Fast timestamp already on Nostr since/);
    const fast = await call("get_proof", { hash: h });
    assert.equal(fast.isError, false, fast.text);
    assert.equal(fast.json.format, "btcnotar-nostr");
    assert.match(fast.text, /Not in Bitcoin yet/);
    const vf = await call("verify_proof", { proof: fast.json, hash: h });
    assert.equal(vf.json.valid, true, vf.text);
    assert.equal(vf.json.level, "nostr");
    assert.match(vf.text, /Fast timestamp: the document existed at/);
    const forged = structuredClone(fast.json);
    forged.event.created_at -= 86400;
    assert.equal((await call("verify_proof", { proof: forged })).json.reason, "bad-nostr-signature");

    // Bitcoin batch: the proof file carries the stamp
    const batch = await (await fetch(`${base}/api/notary/settle`, { method: "POST", headers: { "x-admin-key": "test-admin" } })).json();
    assert.ok(batch.txid, JSON.stringify(batch));
    const p = await call("get_proof", { hash: h });
    assert.equal(p.json.format, "btcnotar-proof");
    assert.equal(p.json.nostr.event.id, stamp.event.id);
    const vp = await call("verify_proof", { proof: p.json, hash: h });
    assert.equal(vp.json.valid, true, vp.text);
    assert.equal(vp.json.nostr.valid, true);
    assert.match(vp.text, /Also on Nostr since/);
    const rest = await (await fetch(`${base}/api/notary/prooffile/${h}`)).json();
    assert.equal(rest.nostr.event.id, stamp.event.id);
    // the stamp stays available after the Bitcoin batch
    assert.equal((await fetch(`${base}/api/notary/nostr/${h}`)).status, 200);
});

test("fast timestamp: bad and unknown hashes", async () => {
    assert.equal((await fetch(`${base}/api/notary/nostr/xyz`)).status, 400);
    assert.equal((await fetch(`${base}/api/notary/nostr/${sha256Hex("unknown")}`)).status, 404);
});
