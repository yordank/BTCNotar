// BTCNotar on Nostr.
//
// 1. Data Vending Machine (NIP-90), job kind 5906 "Hash timestamping on Bitcoin":
//      request  kind 5906  tags ["i", <sha256 hex | text>, "text"] or ["i", <event id>, "event"]  (max 20 inputs)
//      feedback kind 7000  status "processing" with the time of the next Bitcoin batch
//      result   kind 6906  content = JSON { proofs: [<btcnotar proof file>, ...] } when all inputs are in a block
//    Free, like the HTTP queue. Limit: 30 new hashes per hour per pubkey.
//    A "text" input that is 64 hex chars is taken as a SHA-256 hash; any other text is hashed (SHA-256, UTF-8).
//    An "event" input is a Nostr event id, which is already a SHA-256 hash of the event.
// 2. NIP-89 handler announcement (kind 31990) so Nostr clients and agents can find the DVM.
// 3. A public note (kind 1) for every new Bitcoin transaction (txid, Merkle root, number of hashes).
// 4. Profile (kind 0) and NIP-05: GET /.well-known/nostr.json -> btcnotar@www.btcnotar.com
// 5. Fast timestamps: about every minute, the hashes that came in since the last minute go into one
//    Merkle tree (same tree as for Bitcoin) and its root is published in a signed event, kind 1906.
//    Each hash gets a "Nostr stamp" (Merkle path + event) right away; Bitcoin follows in about an hour.
//    Saved in DATA_DIR/nostr-stamps.jsonl. NOSTR_STAMP_SEC (default 60), NOSTR_STAMPS=0 turns it off.
//
// Turned on by NOSTR_ENABLED=1. Key: NOSTR_SECRET_KEY (nsec or hex); if not set, a key is created
// once and kept in DATA_DIR/nostr-key.json (it never leaves the server).
// Relays: NOSTR_RELAYS (comma separated), default below.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { MerkleTree, nostrStampTemplate, toNostrStamp, NOSTR_STAMP_KIND } from "btcnotar";

export const DVM_KIND = 5906;
export const RESULT_KIND = DVM_KIND + 1000;
const DEFAULT_RELAYS = ["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net", "wss://nostr.mom"];
const MAX_INPUTS = 20;
const PER_HOUR = 30;
const JOB_TTL_MS = 48 * 3600_000;
const TICK_MS = 2 * 60_000;

const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const isHash = (s) => /^[0-9a-f]{64}$/i.test(String(s || ""));

/**
 * Small relay client on top of the "ws" package. nostr-tools' SimplePool crashed the process:
 * when a relay is slow or down it closes the socket in a way that emits an unhandled 'error'.
 * Here every socket always has an error listener, every JSON.parse is guarded, and incoming
 * events are signature-checked before use.
 */
export function createRelayPool(WebSocket, { verifyEvent, log = () => {} } = {}) {
    const subs = []; // { filters, onevent, sockets: Map(url -> ws) }
    const open = (url) => {
        const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
        ws.on("error", () => {}); // never unhandled
        return ws;
    };
    const parse = (data) => {
        try {
            return JSON.parse(String(data));
        } catch {
            return null;
        }
    };

    function publishOne(url, ev) {
        return new Promise((resolve, reject) => {
            let done = false;
            const ws = open(url);
            const finish = (ok, why) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try {
                    ws.terminate();
                } catch {}
                ok ? resolve(why) : reject(new Error(why));
            };
            const timer = setTimeout(() => finish(false, "timeout"), 10_000);
            timer.unref?.();
            ws.on("open", () => ws.send(JSON.stringify(["EVENT", ev])));
            ws.on("message", (data) => {
                const m = parse(data);
                if (Array.isArray(m) && m[0] === "OK" && m[1] === ev.id) finish(m[2] === true, m[3] || (m[2] ? "ok" : "rejected"));
            });
            ws.on("error", (e) => finish(false, e?.message || "error"));
            ws.on("close", () => finish(false, "closed"));
        });
    }

    function connectSub(sub, url, attempt = 0) {
        if (sub.closed) return;
        const ws = open(url);
        sub.sockets.set(url, ws);
        const id = "btcnotar-" + Math.random().toString(36).slice(2, 10);
        ws.on("open", () => {
            attempt = 0;
            ws.send(JSON.stringify(["REQ", id, ...sub.filters()]));
        });
        ws.on("message", (data) => {
            const m = parse(data);
            if (!Array.isArray(m) || m[0] !== "EVENT" || m[1] !== id) return;
            const ev = m[2];
            if (!ev || typeof ev !== "object" || !verifyEvent(ev)) return;
            try {
                sub.onevent(ev);
            } catch (e) {
                log("nostr: handler error " + (e?.message || e));
            }
        });
        ws.on("close", () => {
            if (sub.closed) return;
            const wait = Math.min(300_000, 5_000 * 2 ** Math.min(attempt, 6)); // 5 s .. 5 min
            const t = setTimeout(() => connectSub(sub, url, attempt + 1), wait);
            t.unref?.();
        });
    }

    return {
        publish: (relays, ev) => relays.map((url) => publishOne(url, ev)),
        // filters may be a function so a reconnect asks only for new events
        subscribeMany(relays, filters, { onevent }) {
            const sub = { filters: typeof filters === "function" ? filters : () => filters, onevent, sockets: new Map(), closed: false };
            subs.push(sub);
            for (const url of relays) connectSub(sub, url);
            return {
                close() {
                    sub.closed = true;
                    for (const ws of sub.sockets.values()) {
                        try {
                            ws.terminate();
                        } catch {}
                    }
                },
            };
        },
    };
}

/** Turn the "i" tags of a job request into hashes. Exported for tests. */
export function inputsToHashes(tags) {
    const inputs = (tags || []).filter((t) => t[0] === "i").slice(0, MAX_INPUTS);
    const out = [];
    for (const t of inputs) {
        const [, data, type = "text"] = t;
        if (type === "event" && isHash(data)) out.push({ input: t, hash: data.toLowerCase(), from: "event" });
        else if (type === "text" && isHash(data)) out.push({ input: t, hash: data.toLowerCase(), from: "hash" });
        else if (type === "text" && data) out.push({ input: t, hash: sha256(data), from: "text" });
    }
    return out;
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return fallback;
    }
}
function writeJson(file, value, mode) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
}

/**
 * Fast timestamps: one signed Merkle root per minute (kind 1906). Exported for tests.
 * Records are kept in an append-only JSON-lines file:
 *   { event, leaves, relays, tries }      a new stamp event
 *   { update: <event id>, relays, tries } relays after a (re)publish
 *
 * @param {object} o
 * @param {string} o.file
 * @param {(tmpl) => object} o.sign                  template -> signed Nostr event
 * @param {(ev) => Promise<string[]>} o.publishTo     relays that accepted the event
 * @param {() => any} o.getNotary
 * @param {() => Promise<{height:number, hash:string}>} [o.getTip]  latest Bitcoin block
 * @param {string} [o.server]
 */
export function createStamper({ file, sign, publishTo, getNotary, getTip, server = null, everyMs = 60_000, maxTries = 5, log = () => {} }) {
    const records = [];
    const byId = new Map();
    const byHash = new Map();
    const index = (rec) => {
        records.push(rec);
        byId.set(rec.event.id, rec);
        for (const h of rec.leaves) if (!byHash.has(h)) byHash.set(h, rec);
    };
    try {
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
            if (!line.trim()) continue;
            let o;
            try {
                o = JSON.parse(line);
            } catch {
                continue; // a line cut by a crash
            }
            if (o?.event?.id && Array.isArray(o.leaves)) index({ event: o.event, leaves: o.leaves, relays: o.relays || [], tries: o.tries || 0 });
            else if (o?.update && byId.has(o.update)) Object.assign(byId.get(o.update), { relays: o.relays || [], tries: o.tries || 0 });
        }
    } catch {}
    const append = (o) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(o) + "\n");
    };

    const trees = new Map(); // event id -> MerkleTree (small cache)
    function treeFor(rec) {
        let t = trees.get(rec.event.id);
        if (!t) {
            t = new MerkleTree(rec.leaves);
            trees.set(rec.event.id, t);
            if (trees.size > 20) trees.delete(trees.keys().next().value);
        }
        return t;
    }

    async function publish(rec) {
        rec.relays = await publishTo(rec.event).catch(() => []);
        rec.tries++;
        append({ update: rec.event.id, relays: rec.relays, tries: rec.tries });
        if (!rec.relays.length) log(`nostr: stamp ${rec.event.id.slice(0, 12)} not accepted by any relay (try ${rec.tries}/${maxTries})`);
    }

    let nextAt = Date.now() + everyMs;
    let running = false;
    async function tick() {
        if (running) return null;
        running = true;
        nextAt = Date.now() + everyMs;
        try {
            // events that no relay took yet (relays down): try again, a few per minute
            let retries = 0;
            for (const rec of records.slice(-10)) {
                if (retries >= 3) break;
                if (rec.relays.length || rec.tries >= maxTries) continue;
                retries++;
                await publish(rec);
            }

            const n = getNotary();
            if (!n) return null;
            const pending = await n.store.listPending();
            const fresh = [...new Set(pending.map((p) => String(p.hash).toLowerCase()))].filter((h) => !byHash.has(h));
            if (!fresh.length) return null;

            let block = null;
            try {
                block = (await getTip?.()) || null;
            } catch {}
            const tree = new MerkleTree(fresh);
            const prev = records.length ? records[records.length - 1].event.id : null;
            const event = sign(nostrStampTemplate({ merkleRoot: tree.root, count: fresh.length, prev, block, server }));
            const rec = { event, leaves: fresh, relays: [], tries: 0 };
            // Saved before publishing: the signed stamp exists even if relays are slow (relays: [] says so).
            index(rec);
            append(rec);
            trees.set(event.id, tree);
            await publish(rec);
            return rec;
        } catch (e) {
            log("nostr: stamp error " + (e?.message || e));
            return null;
        } finally {
            running = false;
        }
    }

    return {
        tick,
        records,
        /** Nostr stamp for a hash, or null. */
        stampFor(hash) {
            const rec = byHash.get(String(hash || "").toLowerCase());
            if (!rec) return null;
            return toNostrStamp({ hash, leaves: treeFor(rec), event: rec.event, relays: rec.relays, server });
        },
        /** When the next minute's stamp is made (ISO). */
        nextStampAt: () => new Date(nextAt).toISOString(),
        everyMs,
    };
}

/**
 * @param {object} o
 * @param {import("express").Express} o.app
 * @param {() => any} o.getNotary         returns the BTCNotar instance or null
 * @param {(n, hash, opts) => Promise<object>} o.queueHash
 * @param {(n, hash) => Promise<object>} o.verifyHash
 * @param {(n, hash, server) => Promise<object>} o.proofFileFor
 * @param {string} o.publicUrl
 * @param {string} o.dataDir
 * @param {object} [o.stats]             createStats() result (optional)
 * @param {object} [o.pool]              a nostr-tools SimplePool (tests pass a fake)
 */
export async function startNostr(o) {
    const { app, env = process.env, log = console.log } = o;
    if (env.NOSTR_ENABLED !== "1" && env.NOSTR_ENABLED !== "true") {
        log("nostr: off (set NOSTR_ENABLED=1 to turn it on)");
        return null;
    }
    try {
        return await start(o);
    } catch (e) {
        log(`nostr: could not start (${e?.message || e}) — the site keeps working without it`);
        return null;
    }
}

async function start({ app, getNotary, queueHash, verifyHash, proofFileFor, publicUrl, dataDir, stats, pool: givenPool, env = process.env, log = console.log }) {
    const { finalizeEvent, getPublicKey, generateSecretKey, verifyEvent, nip19 } = await import("nostr-tools");
    const pool = givenPool || createRelayPool((await import("ws")).default, { verifyEvent, log });

    // ---- key ----
    let sk;
    const raw = (env.NOSTR_SECRET_KEY || "").trim();
    if (raw.startsWith("nsec")) sk = nip19.decode(raw).data;
    else if (isHash(raw)) sk = Uint8Array.from(Buffer.from(raw, "hex"));
    else {
        const keyFile = path.join(dataDir, "nostr-key.json");
        const saved = readJson(keyFile, null);
        if (saved?.sk && isHash(saved.sk)) sk = Uint8Array.from(Buffer.from(saved.sk, "hex"));
        else {
            sk = generateSecretKey();
            writeJson(keyFile, { sk: Buffer.from(sk).toString("hex"), createdAt: new Date().toISOString() }, 0o600);
            log("nostr: created a new key in " + keyFile);
        }
    }
    const pk = getPublicKey(sk);
    const npub = nip19.npubEncode(pk);
    const relays = (env.NOSTR_RELAYS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const RELAYS = relays.length ? relays : DEFAULT_RELAYS;
    const base = publicUrl.replace(/\/+$/, "");
    const host = new URL(base).host;

    const sign = (tmpl) => finalizeEvent({ created_at: Math.floor(Date.now() / 1000), content: "", tags: [], ...tmpl }, sk);
    async function publish(ev, extraRelays = []) {
        const targets = [...new Set([...RELAYS, ...extraRelays.filter((r) => /^wss:\/\//.test(r))])].slice(0, 8);
        // A relay that never answers must not block anything: give up after 10 s.
        const results = await Promise.race([
            Promise.allSettled(pool.publish(targets, ev)),
            new Promise((r) => setTimeout(() => r([]), 10_000).unref?.()),
        ]);
        const ok = results.filter((r) => r.status === "fulfilled").length;
        if (!ok) log(`nostr: kind ${ev.kind} not accepted by any relay`);
        return ok;
    }

    // Publish and say which relays took it (for stamps: the relays are part of the proof).
    async function publishTo(ev) {
        const targets = RELAYS.slice(0, 8);
        const results = await Promise.race([
            Promise.allSettled(pool.publish(targets, ev)),
            new Promise((r) => setTimeout(() => r([]), 10_000).unref?.()),
        ]);
        return targets.filter((_, i) => results[i]?.status === "fulfilled");
    }

    // ---- fast timestamps (kind 1906), see createStamper ----
    const stamper =
        env.NOSTR_STAMPS === "0" || env.NOSTR_STAMPS === "false"
            ? null
            : createStamper({
                  file: path.join(dataDir, "nostr-stamps.jsonl"),
                  sign,
                  publishTo,
                  getNotary,
                  getTip: () => getNotary()?.provider?.fetchTip?.(),
                  server: base,
                  everyMs: Math.max(2, Number(env.NOSTR_STAMP_SEC) || 60) * 1000,
                  log,
              });

    // ---- state on disk ----
    const jobsFile = path.join(dataDir, "nostr-jobs.json");
    const state = readJson(jobsFile, { jobs: {}, announced: [], seen: [] });
    state.jobs ||= {};
    state.announced ||= [];
    state.seen ||= [];
    const save = () => writeJson(jobsFile, state);

    // ---- NIP-05 + info ----
    app.get("/.well-known/nostr.json", (req, res) => {
        res.set("Access-Control-Allow-Origin", "*");
        res.json({ names: { btcnotar: pk, _: pk }, relays: { [pk]: RELAYS } });
    });
    app.get("/api/nostr", (req, res) => {
        res.json({
            npub,
            pubkey: pk,
            nip05: `btcnotar@${host}`,
            relays: RELAYS,
            dvm: { requestKind: DVM_KIND, resultKind: RESULT_KIND },
            stamps: stamper ? { kind: NOSTR_STAMP_KIND, everySeconds: stamper.everyMs / 1000 } : null,
        });
    });

    // ---- profile + NIP-89 handler (on every start; replaceable events) ----
    const about =
        "Free Bitcoin timestamps. Send a SHA-256 hash (or text, or a Nostr event id) and get a proof that it existed, anchored in a Bitcoin block. " +
        `DVM kind ${DVM_KIND}. Only hashes are sent. ${base}`;
    await publish(
        sign({
            kind: 0,
            content: JSON.stringify({ name: "BTCNotar", display_name: "BTCNotar", about, picture: `${base}/icon.png`, website: base, nip05: `btcnotar@${host}`, bot: true }),
        })
    );
    await publish(
        sign({
            kind: 31990,
            content: JSON.stringify({
                name: "BTCNotar — Bitcoin timestamps",
                about:
                    `Job kind ${DVM_KIND}: timestamp up to ${MAX_INPUTS} inputs per job on Bitcoin. Input "i" tags: a SHA-256 hash or any text ("text"), or a Nostr event id ("event"). ` +
                    `Feedback (kind 7000) says when the next Bitcoin batch goes out (about every hour). Result (kind ${RESULT_KIND}) has the proof files, verifiable with only the blockchain. Free.`,
                picture: `${base}/icon.png`,
                website: base,
                encryptionSupported: false,
            }),
            tags: [
                ["d", "btcnotar-timestamp"],
                ["k", String(DVM_KIND)],
                ["t", "bitcoin"],
                ["t", "timestamp"],
                ["t", "notarization"],
            ],
        })
    );
    log(`nostr: on — ${npub}, DVM kind ${DVM_KIND}, relays ${RELAYS.join(", ")}`);

    // ---- incoming jobs ----
    const hourly = new Map(); // pubkey -> [timestamps]
    function allow(pubkey, n) {
        const now = Date.now();
        const list = (hourly.get(pubkey) || []).filter((t) => now - t < 3600_000);
        if (list.length + n > PER_HOUR) return false;
        for (let i = 0; i < n; i++) list.push(now);
        hourly.set(pubkey, list);
        return true;
    }
    const feedback = (job, status, info, relayHints = []) =>
        publish(
            sign({
                kind: 7000,
                tags: [
                    ["status", status, info],
                    ["e", job.id],
                    ["p", job.pubkey],
                ],
            }),
            relayHints
        );

    async function onJob(ev) {
        if (state.seen.includes(ev.id) || state.jobs[ev.id]) return;
        state.seen.push(ev.id);
        if (state.seen.length > 2000) state.seen.splice(0, state.seen.length - 2000);
        const targeted = ev.tags.filter((t) => t[0] === "p").map((t) => t[1]);
        if (targeted.length && !targeted.includes(pk)) return save(); // job for another provider
        const relayHints = (ev.tags.find((t) => t[0] === "relays") || []).slice(1);
        const items = inputsToHashes(ev.tags);
        if (!items.length) return feedback(ev, "error", "no valid input: send i tags with a sha256 hash, text, or an event id", relayHints);
        if (!allow(ev.pubkey, items.length)) return feedback(ev, "error", `limit: ${PER_HOUR} hashes per hour per pubkey`, relayHints);
        const n = getNotary();
        if (!n) return feedback(ev, "error", "notary is not running", relayHints);
        let next = null;
        for (const it of items) {
            const st = await queueHash(n, it.hash, { ip: "nostr:" + ev.pubkey, admin: true });
            next = st?.nextSettleAt || next;
        }
        state.jobs[ev.id] = { id: ev.id, pubkey: ev.pubkey, request: ev, items, relayHints, createdAt: Date.now() };
        save();
        stats?.bump?.("hashesSubmitted", items.length);
        stats?.bump?.("nostrJobs");
        stats?.event?.("agent", "Nostr DVM job: timestamp", items.length);
        await feedback(ev, "processing", `queued ${items.length} hash(es); in Bitcoin with the next batch${next ? " at " + next : ""} (about every hour)`, relayHints);
        await tick(); // maybe already anchored
    }

    // ---- results + announcements ----
    let ticking = false;
    async function tick() {
        if (ticking) return;
        ticking = true;
        try {
            const n = getNotary();
            if (!n) return;
            for (const job of Object.values(state.jobs)) {
                if (Date.now() - job.createdAt > JOB_TTL_MS) {
                    await feedback(job, "error", "not anchored within 48 hours", job.relayHints);
                    delete state.jobs[job.id];
                    continue;
                }
                const checks = await Promise.all(job.items.map((it) => verifyHash(n, it.hash).catch(() => null)));
                if (!checks.every((c) => c?.valid)) continue;
                const proofs = await Promise.all(job.items.map((it) => proofFileFor(n, it.hash, base)));
                await publish(
                    sign({
                        kind: RESULT_KIND,
                        content: JSON.stringify({ proofs }),
                        tags: [["request", JSON.stringify(job.request)], ["e", job.id], ["p", job.pubkey], ...job.items.map((it) => it.input), ["t", "bitcoin"]],
                    }),
                    job.relayHints
                );
                delete state.jobs[job.id];
                stats?.event?.("proof", "Nostr DVM result: proof published", job.items.length);
            }

            // public note for each new Bitcoin transaction
            const batches = (await n.store.listBatches()).filter((b) => b.txid && b.status !== "signed");
            if (!state.announcedInit) {
                state.announced = batches.map((b) => b.txid); // do not post old ones
                state.announcedInit = true;
            }
            for (const b of batches) {
                if (state.announced.includes(b.txid)) continue;
                const count = Array.isArray(b.hashes) ? new Set(b.hashes).size : "";
                await publish(
                    sign({
                        kind: 1,
                        content:
                            `New Bitcoin timestamp batch${count ? `: ${count} hash${count === 1 ? "" : "es"}` : ""}.\n\n` +
                            `Tx: https://mempool.space/tx/${b.txid}\nMerkle root: ${b.merkleRoot}\n\n` +
                            `Timestamp your own data for free: ${base} (or Nostr DVM kind ${DVM_KIND})`,
                        tags: [
                            ["t", "bitcoin"],
                            ["t", "timestamp"],
                            ["r", `https://mempool.space/tx/${b.txid}`],
                        ],
                    })
                );
                state.announced.push(b.txid);
            }
            if (state.announced.length > 500) state.announced.splice(0, state.announced.length - 500);
            save();
        } catch (e) {
            log("nostr: tick error " + (e?.message || e));
        } finally {
            ticking = false;
        }
    }

    let lastSeen = Math.floor(Date.now() / 1000) - 600;
    pool.subscribeMany(RELAYS, () => [{ kinds: [DVM_KIND], since: lastSeen }], {
        onevent: (ev) => {
            lastSeen = Math.max(lastSeen, Math.min(ev.created_at || 0, Math.floor(Date.now() / 1000)) - 60);
            onJob(ev).catch((e) => log("nostr: job error " + (e?.message || e)));
        },
    });
    const timer = setInterval(tick, TICK_MS);
    timer.unref?.();
    tick();
    if (stamper) {
        const stampTimer = setInterval(stamper.tick, stamper.everyMs);
        stampTimer.unref?.();
    }
    log(`nostr: fast timestamps ${stamper ? `on — kind ${NOSTR_STAMP_KIND} every ${stamper.everyMs / 1000} s` : "off"}`);

    return { pubkey: pk, npub, relays: RELAYS, onJob, tick, state, stamper };
}
