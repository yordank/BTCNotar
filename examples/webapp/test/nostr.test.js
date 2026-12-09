// Nostr DVM (kind 5906) with a fake relay pool and a fake notary.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools";
import { verifyNostrStamp, NOSTR_STAMP_KIND } from "btcnotar";
import { startNostr, inputsToHashes, createStamper, DVM_KIND, RESULT_KIND } from "../nostr.js";

const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function fakePool() {
    const published = [];
    let onevent = null;
    return {
        published,
        emit: (ev) => onevent(ev),
        publish: (relays, ev) => {
            published.push(ev);
            return relays.map(() => Promise.resolve("ok"));
        },
        subscribeMany: (relays, filters, h) => {
            onevent = h.onevent;
            return { close() {} };
        },
    };
}

const TIP = { height: 927000, hash: "00".repeat(8) + "ab".repeat(24) };

function fakeNotary() {
    const anchored = new Set();
    const batches = [];
    const pending = [];
    return {
        anchored,
        batches,
        pending,
        store: { listBatches: async () => batches, listPending: async () => pending },
        provider: { fetchTip: async () => TIP },
        queued: [],
    };
}

async function setup() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-nostr-"));
    const pool = fakePool();
    const n = fakeNotary();
    const app = express();
    const events = [];
    const node = await startNostr({
        app,
        env: { NOSTR_ENABLED: "1", NOSTR_RELAYS: "wss://relay.test" },
        log: () => {},
        pool,
        dataDir,
        publicUrl: "https://www.btcnotar.com",
        getNotary: () => n,
        queueHash: async (_n, hash) => {
            n.queued.push(hash);
            return { hash, status: "pending", nextSettleAt: "2026-12-01T10:00:00.000Z" };
        },
        verifyHash: async (_n, hash) => (n.anchored.has(hash) ? { valid: true, txid: "aa".repeat(32), blockHeight: 978200 } : { valid: false, reason: "pending" }),
        proofFileFor: async (_n, hash) => ({ format: "btcnotar-proof", version: 1, hash }),
        stats: { bump: () => {}, event: (...a) => events.push(a) },
    });
    return { node, pool, n, dataDir, events };
}

test("inputsToHashes: hash, text, event; max 20", () => {
    const h = "ab".repeat(32);
    const r = inputsToHashes([
        ["i", h, "text"],
        ["i", "hello", "text"],
        ["i", "cd".repeat(32), "event"],
        ["i", "not-an-id", "event"],
        ["p", "x"],
    ]);
    assert.deepEqual(
        r.map((x) => [x.hash, x.from]),
        [
            [h, "hash"],
            [sha("hello"), "text"],
            ["cd".repeat(32), "event"],
        ]
    );
    assert.equal(inputsToHashes(Array.from({ length: 30 }, (_, i) => ["i", "t" + i, "text"])).length, 20);
});

test("start: profile, NIP-89 handler, signed events", async () => {
    const { node, pool } = await setup();
    const kinds = pool.published.map((e) => e.kind);
    assert.deepEqual(kinds.slice(0, 2), [0, 31990]);
    const handler = pool.published[1];
    assert.ok(handler.tags.some((t) => t[0] === "k" && t[1] === String(DVM_KIND)));
    assert.ok(pool.published.every((e) => verifyEvent(e) && e.pubkey === node.pubkey));
    assert.match(node.npub, /^npub1/);
});

test("job: processing feedback, then result with proofs when anchored", async () => {
    const { node, pool, n } = await setup();
    const sk = generateSecretKey();
    const job = finalizeEvent({ kind: DVM_KIND, created_at: Math.floor(Date.now() / 1000), content: "", tags: [["i", "my contract v1", "text"]] }, sk);
    await node.onJob(job);

    const fb = pool.published.find((e) => e.kind === 7000);
    assert.equal(fb.tags.find((t) => t[0] === "status")[1], "processing");
    assert.equal(fb.tags.find((t) => t[0] === "e")[1], job.id);
    assert.equal(fb.tags.find((t) => t[0] === "p")[1], getPublicKey(sk));
    assert.deepEqual(n.queued, [sha("my contract v1")]);
    assert.ok(!pool.published.some((e) => e.kind === RESULT_KIND), "no result while pending");

    n.anchored.add(sha("my contract v1"));
    await node.tick();
    const res = pool.published.find((e) => e.kind === RESULT_KIND);
    assert.ok(res, "result published");
    assert.equal(JSON.parse(res.content).proofs[0].hash, sha("my contract v1"));
    assert.equal(res.tags.find((t) => t[0] === "e")[1], job.id);
    assert.equal(JSON.parse(res.tags.find((t) => t[0] === "request")[1]).id, job.id);
    assert.ok(verifyEvent(res));
    assert.equal(Object.keys(node.state.jobs).length, 0);

    await node.onJob(job); // same job again: ignored
    assert.equal(n.queued.length, 1);
});

test("job for another provider is ignored; bad input gets an error", async () => {
    const { node, pool, n } = await setup();
    const sk = generateSecretKey();
    const other = finalizeEvent({ kind: DVM_KIND, created_at: 1, content: "", tags: [["i", "x", "text"], ["p", "11".repeat(32)]] }, sk);
    await node.onJob(other);
    assert.equal(n.queued.length, 0);
    const bad = finalizeEvent({ kind: DVM_KIND, created_at: 2, content: "", tags: [["i", "zz", "event"]] }, sk);
    await node.onJob(bad);
    const fb = pool.published.find((e) => e.kind === 7000);
    assert.equal(fb.tags.find((t) => t[0] === "status")[1], "error");
});

test("rate limit: 30 hashes per hour per pubkey", async () => {
    const { node, pool, n } = await setup();
    const sk = generateSecretKey();
    for (let k = 0; k < 2; k++) {
        const tags = Array.from({ length: 20 }, (_, i) => ["i", `doc ${k} ${i}`, "text"]);
        await node.onJob(finalizeEvent({ kind: DVM_KIND, created_at: 10 + k, content: "", tags }, sk));
    }
    assert.equal(n.queued.length, 20);
    const errs = pool.published.filter((e) => e.kind === 7000 && e.tags.find((t) => t[0] === "status")[1] === "error");
    assert.equal(errs.length, 1);
});

test("new Bitcoin batch: one public note; old batches are not posted", async () => {
    const { node, pool, n } = await setup();
    n.batches.push({ txid: "01".repeat(32), merkleRoot: "02".repeat(32), hashes: ["a", "b"], status: "broadcast" }); // existed before start? no: tick at start already ran
    await node.tick();
    const notes1 = pool.published.filter((e) => e.kind === 1);
    assert.equal(notes1.length, 1);
    assert.match(notes1[0].content, /2 hashes/);
    assert.match(notes1[0].content, /mempool\.space\/tx\/0101/);
    n.batches.push({ txid: "03".repeat(32), merkleRoot: "04".repeat(32), hashes: ["c"], status: "signed" }); // not broadcast yet
    await node.tick();
    assert.equal(pool.published.filter((e) => e.kind === 1).length, 1);
});

test("off unless NOSTR_ENABLED", async () => {
    const r = await startNostr({ app: express(), env: {}, log: () => {} });
    assert.equal(r, null);
});

test("relay pool: OK, bad JSON, silent and dead relays never crash; events are signature-checked", async () => {
    const { WebSocketServer, default: WS } = await import("ws");
    const { createRelayPool } = await import("../nostr.js");
    const good = new WebSocketServer({ port: 0 });
    const junk = new WebSocketServer({ port: 0 });
    const silent = new WebSocketServer({ port: 0 });
    good.on("connection", (s) =>
        s.on("message", (d) => {
            const m = JSON.parse(String(d));
            if (m[0] === "EVENT") s.send(JSON.stringify(["OK", m[1].id, true, ""]));
            if (m[0] === "REQ") {
                const sk = generateSecretKey();
                const okEv = finalizeEvent({ kind: DVM_KIND, created_at: 5, content: "", tags: [["i", "x", "text"]] }, sk);
                const forged = { ...okEv, content: "changed" };
                s.send("not json");
                s.send(JSON.stringify(["EVENT", m[1], forged]));
                s.send(JSON.stringify(["EVENT", m[1], okEv]));
            }
        })
    );
    junk.on("connection", (s) => s.on("message", () => s.send("Request served by echo")));
    silent.on("connection", () => {});
    const url = (srv) => `ws://127.0.0.1:${srv.address().port}`;
    const pool = createRelayPool(WS, { verifyEvent });
    const ev = finalizeEvent({ kind: 1, created_at: 1, content: "hi", tags: [] }, generateSecretKey());
    const t0 = Date.now();
    const res = await Promise.allSettled(pool.publish([url(good), url(junk), "ws://127.0.0.1:1", "wss://does-not-exist.invalid"], ev));
    assert.equal(res[0].status, "fulfilled");
    assert.ok(res.slice(1).every((r) => r.status === "rejected"));
    assert.ok(Date.now() - t0 < 12_000);

    const got = [];
    const sub = pool.subscribeMany([url(good), url(junk), url(silent), "ws://127.0.0.1:1"], () => [{ kinds: [DVM_KIND] }], { onevent: (e) => got.push(e) });
    await new Promise((r) => setTimeout(r, 500));
    sub.close();
    assert.equal(got.length, 1, "only the correctly signed event");
    assert.equal(got[0].content, "");
    for (const s of [good, junk, silent]) s.close();
});

test("fast stamps: one kind 1906 event per minute with only the new hashes", async () => {
    const { node, pool, n } = await setup();
    assert.ok(node.stamper, "on by default");
    n.pending.push({ hash: sha("a") }, { hash: sha("b") }, { hash: sha("a") });
    await node.stamper.tick();

    const evs = () => pool.published.filter((e) => e.kind === NOSTR_STAMP_KIND);
    assert.equal(evs().length, 1);
    assert.ok(verifyEvent(evs()[0]), "nostr-tools accepts the event");
    assert.deepEqual(evs()[0].tags.find((t) => t[0] === "count"), ["count", "2"]);
    assert.deepEqual(evs()[0].tags.find((t) => t[0] === "block"), ["block", String(TIP.height), TIP.hash]);

    for (const h of [sha("a"), sha("b")]) {
        const s = node.stamper.stampFor(h);
        const v = verifyNostrStamp(s, { hash: h, pubkey: node.pubkey });
        assert.equal(v.valid, true, v.reason);
        assert.deepEqual(s.relays, ["wss://relay.test"]);
        assert.deepEqual(v.afterBlock, TIP);
    }
    assert.equal(node.stamper.stampFor(sha("unknown")), null);

    // nothing new: no event
    assert.equal(await node.stamper.tick(), null);
    assert.equal(evs().length, 1);

    // a new hash: the next event has only it, and points to the previous event
    n.pending.push({ hash: sha("c") });
    await node.stamper.tick();
    assert.equal(evs().length, 2);
    assert.deepEqual(evs()[1].tags.find((t) => t[0] === "count"), ["count", "1"]);
    assert.deepEqual(evs()[1].tags.find((t) => t[0] === "prev"), ["prev", evs()[0].id]);
    assert.ok(node.stamper.nextStampAt() > new Date().toISOString());
});

test("fast stamps: off with NOSTR_STAMPS=0", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-nostr-"));
    const node = await startNostr({
        app: express(),
        env: { NOSTR_ENABLED: "1", NOSTR_RELAYS: "wss://relay.test", NOSTR_STAMPS: "0" },
        log: () => {},
        pool: fakePool(),
        dataDir,
        publicUrl: "https://www.btcnotar.com",
        getNotary: () => fakeNotary(),
    });
    assert.equal(node.stamper, null);
});

test("fast stamps: relays down -> kept with no relays, published again later; saved and loaded from disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-stamps-"));
    const file = path.join(dir, "nostr-stamps.jsonl");
    const sk = generateSecretKey();
    const sign = (tmpl) => finalizeEvent({ created_at: Math.floor(Date.now() / 1000), ...tmpl }, sk);
    let up = false;
    const sent = [];
    const publishTo = async (ev) => {
        sent.push(ev.id);
        return up ? ["wss://r1"] : [];
    };
    const n = fakeNotary();
    n.pending.push({ hash: sha("x") });
    const opts = { file, sign, publishTo, getNotary: () => n, getTip: async () => TIP };

    const st = createStamper(opts);
    await st.tick();
    const first = st.stampFor(sha("x"));
    assert.deepEqual(first.relays, [], "signed, but no relay took it yet");
    assert.equal(verifyNostrStamp(first).valid, true);

    up = true;
    await st.tick(); // no new hashes, but the old event is sent again
    assert.deepEqual(st.stampFor(sha("x")).relays, ["wss://r1"]);
    assert.deepEqual(sent, [first.event.id, first.event.id]);

    // a new process reads the file
    const st2 = createStamper(opts);
    assert.deepEqual(st2.stampFor(sha("x")).relays, ["wss://r1"]);
    assert.equal(st2.stampFor(sha("x")).event.id, first.event.id);
    assert.equal(await st2.tick(), null, "a stamped hash is not stamped again");

    // a line cut by a crash is skipped
    fs.appendFileSync(file, '{"event":{"id":');
    assert.ok(createStamper(opts).stampFor(sha("x")));

    // no notary: nothing
    assert.equal(await createStamper({ ...opts, file: path.join(dir, "b.jsonl"), getNotary: () => null }).tick(), null);
});

test("fast stamps: the event chain links each minute to the one before, also after a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-stamps-"));
    const sk = generateSecretKey();
    const n = fakeNotary();
    const opts = {
        file: path.join(dir, "s.jsonl"),
        sign: (tmpl) => finalizeEvent({ created_at: Math.floor(Date.now() / 1000), ...tmpl }, sk),
        publishTo: async () => ["wss://r1"],
        getNotary: () => n,
    };
    n.pending.push({ hash: sha("1") });
    const a = await createStamper(opts).tick();
    assert.equal(a.event.tags.find((t) => t[0] === "prev"), undefined, "first event has no prev");
    assert.equal(a.event.tags.find((t) => t[0] === "block"), undefined, "no tip: no block tag");
    n.pending.push({ hash: sha("2") });
    const b = await createStamper(opts).tick();
    assert.deepEqual(b.event.tags.find((t) => t[0] === "prev"), ["prev", a.event.id]);
});
