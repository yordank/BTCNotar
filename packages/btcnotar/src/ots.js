// OpenTimestamps (.ots) support. No bitcoinjs-lib: works in the light "btcnotar/client" entry.
//
// What it does:
//   - proofToOts():   turn a BTCNotar proof (Merkle path + OP_RETURN tx) into a standard .ots file,
//                     so it can be checked with the official OpenTimestamps tools (`ots verify`).
//   - verifyOts():    verify ANY .ots file (ours or from OpenTimestamps) against the blockchain.
//   - stampOts():     also send a hash to the public OpenTimestamps calendars (second, independent anchor).
//   - upgradeOts():   download the finished Bitcoin proof from the calendars later.
//
// The BTCNotar format and the BTCNotar notary are NOT changed by this file.
// Format reference: https://github.com/opentimestamps/python-opentimestamps

import crypto from "node:crypto";
import { MAGIC, httpRequest } from "./chain.js";

/** Magic bytes at the start of every detached .ots file. */
export const OTS_HEADER_MAGIC = Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294", "hex");
export const OTS_MAJOR_VERSION = 1;

const MAX_MSG_LENGTH = 4096; // same limit as the official clients
const MAX_DEPTH = 256;

const OPS = {
    0x02: { name: "sha1", arg: false },
    0x03: { name: "ripemd160", arg: false },
    0x08: { name: "sha256", arg: false },
    0x67: { name: "keccak256", arg: false },
    0xf0: { name: "append", arg: true },
    0xf1: { name: "prepend", arg: true },
    0xf2: { name: "reverse", arg: false },
    0xf3: { name: "hexlify", arg: false },
};
const OP_TAG = Object.fromEntries(Object.entries(OPS).map(([tag, o]) => [o.name, Number(tag)]));

const ATT_BITCOIN = "0588960d73d71901";
const ATT_PENDING = "83dfe30d2ef90c8e";
const ATT_NAMES = { "06869a0d73d71b45": "litecoin", "30fe8087b5c7ead7": "ethereum" };

/** Public OpenTimestamps calendars used by the official client (stamp). */
export const DEFAULT_OTS_CALENDARS = [
    "https://a.pool.opentimestamps.org",
    "https://b.pool.opentimestamps.org",
    "https://a.pool.eternitywall.com",
    "https://ots.btc.catallaxy.com",
];

/**
 * Only these calendar hosts are contacted when a .ots file is upgraded.
 * (A .ots file can contain any URL; we never call an unknown one.) Same list as the official client.
 */
export const OTS_CALENDAR_WHITELIST = ["*.calendar.opentimestamps.org", "*.calendar.eternitywall.com", "*.calendar.catallaxy.com"];

// ---------------------------------------------------------------- bytes

function sha256(b) {
    return crypto.createHash("sha256").update(b).digest();
}
function sha256d(b) {
    return sha256(sha256(b));
}
function reverseHex(hex) {
    return Buffer.from(hex, "hex").reverse().toString("hex");
}

class Reader {
    constructor(buf) {
        this.buf = buf;
        this.pos = 0;
    }
    bytes(n) {
        if (n < 0 || this.pos + n > this.buf.length) throw new Error("ots: unexpected end of data");
        const out = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return out;
    }
    byte() {
        return this.bytes(1)[0];
    }
    varuint() {
        let value = 0;
        let shift = 0;
        for (;;) {
            const b = this.byte();
            value += (b & 0x7f) * 2 ** shift;
            if (!(b & 0x80)) return value;
            shift += 7;
            if (shift > 49) throw new Error("ots: varuint too big");
        }
    }
    varbytes(max) {
        const n = this.varuint();
        if (n > max) throw new Error("ots: field too long");
        return this.bytes(n);
    }
    end() {
        return this.pos >= this.buf.length;
    }
}

function varuint(n) {
    const out = [];
    do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) b |= 0x80;
        out.push(b);
    } while (n > 0);
    return Buffer.from(out);
}
function varbytes(b) {
    return Buffer.concat([varuint(b.length), b]);
}

// ---------------------------------------------------------------- timestamp tree
//
// A timestamp node: { msg: Buffer, attestations: [...], ops: [{ op, arg?, stamp }] }
// attestation: { type: "bitcoin", height } | { type: "pending", uri } | { type, tag, payload }

function newNode(msg) {
    return { msg, attestations: [], ops: [] };
}

function applyOp(op, arg, msg) {
    let out;
    switch (op) {
        case "append":
            out = Buffer.concat([msg, arg]);
            break;
        case "prepend":
            out = Buffer.concat([arg, msg]);
            break;
        case "sha256":
            out = sha256(msg);
            break;
        case "sha1":
        case "ripemd160":
            try {
                out = crypto.createHash(op).update(msg).digest();
            } catch {
                throw new Error(`ots: ${op} is not supported by this Node.js`);
            }
            break;
        case "reverse":
            out = Buffer.from(msg).reverse();
            break;
        case "hexlify":
            out = Buffer.from(msg.toString("hex"), "ascii");
            break;
        default:
            throw new Error(`ots: operation ${op} is not supported`);
    }
    if (out.length > MAX_MSG_LENGTH) throw new Error("ots: message too long");
    return out;
}

/** Add an operation under `node` (or reuse the same one if it is already there). Returns the child node. */
function addOp(node, op, arg) {
    const found = node.ops.find((o) => o.op === op && (!arg || (o.arg && o.arg.equals(arg))));
    if (found) return found.stamp;
    const stamp = newNode(applyOp(op, arg, node.msg));
    node.ops.push(arg ? { op, arg, stamp } : { op, stamp });
    return stamp;
}

function sameAttestation(a, b) {
    if (a.type !== b.type) return false;
    if (a.type === "bitcoin") return a.height === b.height;
    if (a.type === "pending") return a.uri === b.uri;
    return a.tag === b.tag && Buffer.compare(a.payload, b.payload) === 0;
}

/** Merge timestamp `other` (same msg) into `node`. */
function mergeNode(node, other) {
    for (const a of other.attestations) if (!node.attestations.some((x) => sameAttestation(x, a))) node.attestations.push(a);
    for (const o of other.ops) {
        const child = addOp(node, o.op, o.arg);
        mergeNode(child, o.stamp);
    }
}

function readAttestation(r) {
    const tag = r.bytes(8).toString("hex");
    const payload = r.varbytes(8192);
    const pr = new Reader(payload);
    if (tag === ATT_BITCOIN) return { type: "bitcoin", height: pr.varuint() };
    if (tag === ATT_PENDING) {
        const uri = pr.varbytes(1000).toString("utf8");
        if (!/^[a-zA-Z0-9.\-_/:]+$/.test(uri)) throw new Error("ots: bad calendar URI");
        return { type: "pending", uri };
    }
    return { type: ATT_NAMES[tag] || "unknown", tag, payload: Buffer.from(payload) };
}

function attestationBytes(a) {
    let tag, payload;
    if (a.type === "bitcoin") {
        tag = ATT_BITCOIN;
        payload = varuint(a.height);
    } else if (a.type === "pending") {
        tag = ATT_PENDING;
        payload = varbytes(Buffer.from(a.uri, "utf8"));
    } else {
        tag = a.tag;
        payload = a.payload;
    }
    return Buffer.concat([Buffer.from([0x00]), Buffer.from(tag, "hex"), varbytes(payload)]);
}

function readNode(r, msg, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error("ots: too deep");
    const node = newNode(msg);
    const item = (tag) => {
        if (tag === 0x00) {
            node.attestations.push(readAttestation(r));
            return;
        }
        const def = OPS[tag];
        if (!def) throw new Error(`ots: unknown operation 0x${tag.toString(16)}`);
        const arg = def.arg ? Buffer.from(r.varbytes(MAX_MSG_LENGTH)) : undefined;
        const out = applyOp(def.name, arg, msg);
        const stamp = readNode(r, out, depth + 1);
        node.ops.push(arg ? { op: def.name, arg, stamp } : { op: def.name, stamp });
    };
    let tag = r.byte();
    while (tag === 0xff) {
        item(r.byte());
        tag = r.byte();
    }
    item(tag);
    return node;
}

function nodeBytes(node) {
    const items = [
        ...node.attestations.map((a) => attestationBytes(a)),
        ...node.ops.map((o) => {
            const tag = Buffer.from([OP_TAG[o.op]]);
            return Buffer.concat([tag, o.arg ? varbytes(o.arg) : Buffer.alloc(0), nodeBytes(o.stamp)]);
        }),
    ];
    if (items.length === 0) throw new Error("ots: empty timestamp");
    return Buffer.concat(items.map((b, i) => (i < items.length - 1 ? Buffer.concat([Buffer.from([0xff]), b]) : b)));
}

/** Parse a timestamp (no file header) that starts from `msg`. Used for calendar answers. */
export function parseTimestamp(buf, msg) {
    const r = new Reader(Buffer.from(buf));
    const node = readNode(r, Buffer.from(msg));
    if (!r.end()) throw new Error("ots: extra data after the timestamp");
    return node;
}

/**
 * Read a detached .ots file.
 * @returns {{ hashOp: "sha256", hash: string, timestamp: object }}
 */
export function parseOts(buf) {
    buf = Buffer.from(buf);
    const r = new Reader(buf);
    if (!r.bytes(OTS_HEADER_MAGIC.length).equals(OTS_HEADER_MAGIC)) throw new Error("not an OpenTimestamps (.ots) file");
    const version = r.varuint();
    if (version !== OTS_MAJOR_VERSION) throw new Error(`unsupported .ots version: ${version}`);
    const tag = r.byte();
    const lengths = { 0x08: 32, 0x02: 20, 0x03: 20, 0x67: 32 };
    if (!OPS[tag] || !lengths[tag]) throw new Error("ots: unknown file hash type");
    const digest = Buffer.from(r.bytes(lengths[tag]));
    const timestamp = readNode(r, digest);
    if (!r.end()) throw new Error("ots: extra data at the end of the file");
    return { hashOp: OPS[tag].name, hash: digest.toString("hex"), timestamp };
}

/** Write a detached .ots file (Buffer) for a SHA-256 `hash` and its timestamp tree. */
export function serializeOts({ hash, timestamp }) {
    const digest = Buffer.from(String(hash).toLowerCase(), "hex");
    if (digest.length !== 32) throw new Error("hash must be 32 bytes (SHA-256)");
    if (!timestamp?.msg?.equals(digest)) throw new Error("timestamp does not start from this hash");
    return Buffer.concat([OTS_HEADER_MAGIC, varuint(OTS_MAJOR_VERSION), Buffer.from([OP_TAG.sha256]), digest, nodeBytes(timestamp)]);
}

/** All attestations in a tree, each with the message it commits to. */
export function otsAttestations(timestamp) {
    const out = [];
    const walk = (node) => {
        for (const a of node.attestations) out.push({ ...a, msg: node.msg.toString("hex") });
        for (const o of node.ops) walk(o.stamp);
    };
    walk(timestamp);
    return out;
}

/** Short readable info about a .ots file (no network). */
export function otsInfo(buf) {
    const ots = parseOts(buf);
    const atts = otsAttestations(ots.timestamp);
    return {
        hash: ots.hash,
        bitcoin: atts.filter((a) => a.type === "bitcoin").map((a) => a.height),
        pending: atts.filter((a) => a.type === "pending").map((a) => a.uri),
        other: atts.filter((a) => a.type !== "bitcoin" && a.type !== "pending").map((a) => a.type),
    };
}

// ---------------------------------------------------------------- Bitcoin tx helpers

function readCompact(buf, pos) {
    const b = buf[pos];
    if (b < 0xfd) return [b, pos + 1];
    if (b === 0xfd) return [buf.readUInt16LE(pos + 1), pos + 3];
    if (b === 0xfe) return [buf.readUInt32LE(pos + 1), pos + 5];
    return [Number(buf.readBigUInt64LE(pos + 1)), pos + 9];
}

/** Raw tx (hex) -> bytes WITHOUT segwit data (the bytes the txid is made from). */
export function stripWitness(rawHex) {
    const buf = Buffer.from(String(rawHex).trim(), "hex");
    if (buf.length < 10) throw new Error("bad raw transaction");
    if (!(buf[4] === 0x00 && buf[5] !== 0x00)) return buf; // no witness
    let p = 6;
    const start = p;
    let n;
    [n, p] = readCompact(buf, p);
    const nIn = n;
    for (let i = 0; i < nIn; i++) {
        p += 36;
        [n, p] = readCompact(buf, p);
        p += n + 4;
    }
    [n, p] = readCompact(buf, p);
    for (let i = 0, nOut = n; i < nOut; i++) {
        p += 8;
        [n, p] = readCompact(buf, p);
        p += n;
    }
    const end = p; // inputs + outputs
    for (let i = 0; i < nIn; i++) {
        let items;
        [items, p] = readCompact(buf, p);
        for (let j = 0; j < items; j++) {
            [n, p] = readCompact(buf, p);
            p += n;
        }
    }
    if (p + 4 !== buf.length) throw new Error("bad raw transaction");
    return Buffer.concat([buf.subarray(0, 4), buf.subarray(start, end), buf.subarray(p)]);
}

// ---------------------------------------------------------------- BTCNotar proof -> .ots

/**
 * Build a standard .ots file from a BTCNotar proof (proof file or record { hash, merkleRoot, proof, txid }).
 * The transaction must be in a block. Every step is checked; the result is verified against the block header.
 *
 * @param {object} record - BTCNotar proof file / record
 * @param {object} opts.provider - needs fetchRawTransaction, fetchMerkleProof, fetchBlockAtHeight (MempoolProvider has them)
 * @returns {Promise<Buffer>} the .ots file bytes
 */
export async function proofToOts(record, { provider } = {}) {
    if (!record || !record.merkleRoot || !record.txid || !Array.isArray(record.proof)) {
        throw new Error("not an anchored proof (need hash, merkleRoot, proof, txid)");
    }
    if (!provider) throw new Error("provider is required");
    const hash = String(record.hash || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("proof: bad hash");

    const root = newNode(Buffer.from(hash, "hex"));

    // 1. BTCNotar Merkle tree (spec section 2-3): leaf = sha256(00 || h), node = sha256(01 || l || r)
    let node = addOp(addOp(root, "prepend", Buffer.from([0x00])), "sha256");
    for (const step of record.proof) {
        const sib = Buffer.from(String(step.hash), "hex");
        if (sib.length !== 32) throw new Error("proof: bad step hash");
        if (step.position === "left") {
            node = addOp(addOp(node, "prepend", Buffer.concat([Buffer.from([0x01]), sib])), "sha256");
        } else if (step.position === "right") {
            node = addOp(addOp(addOp(node, "prepend", Buffer.from([0x01])), "append", sib), "sha256");
        } else throw new Error("proof: bad step position");
    }
    if (node.msg.toString("hex") !== String(record.merkleRoot).toLowerCase()) throw new Error("merkle-proof-mismatch");

    // 2. Merkle root -> txid: the root sits inside the OP_RETURN of the transaction
    const txBytes = stripWitness(await provider.fetchRawTransaction(record.txid));
    if (sha256d(txBytes).reverse().toString("hex") !== record.txid) throw new Error("raw transaction does not match txid");
    const needle = Buffer.concat([MAGIC, node.msg]);
    const at = txBytes.indexOf(needle);
    if (at < 0) throw new Error("on-chain-data-mismatch");
    const rootAt = at + MAGIC.length;
    node = addOp(node, "prepend", txBytes.subarray(0, rootAt));
    node = addOp(node, "append", txBytes.subarray(rootAt + 32));
    node = addOp(addOp(node, "sha256"), "sha256"); // = txid (internal byte order)

    // 3. txid -> block Merkle root (Bitcoin's own tree, double SHA-256)
    const mp = await provider.fetchMerkleProof(record.txid);
    if (!mp || !Number.isInteger(mp.block_height) || !Array.isArray(mp.merkle)) throw new Error("transaction is not in a block yet");
    const block = await provider.fetchBlockAtHeight(mp.block_height);
    const wanted = reverseHex(block.merkleRoot);

    const climb = (reverseSiblings) => {
        let x = node.msg;
        let pos = mp.pos;
        const steps = [];
        for (const h of mp.merkle) {
            const sib = Buffer.from(reverseSiblings ? reverseHex(h) : h, "hex");
            const left = pos & 1;
            steps.push({ left, sib });
            x = sha256d(left ? Buffer.concat([sib, x]) : Buffer.concat([x, sib]));
            pos >>= 1;
        }
        return x.toString("hex") === wanted ? steps : null;
    };
    // mempool.space/electrs give the hashes in display (reversed) order; accept the other order too.
    const steps = climb(true) || climb(false);
    if (!steps) throw new Error("block Merkle path does not match the block header");
    for (const s of steps) {
        node = addOp(node, s.left ? "prepend" : "append", s.sib);
        node = addOp(addOp(node, "sha256"), "sha256");
    }
    node.attestations.push({ type: "bitcoin", height: mp.block_height });

    return serializeOts({ hash, timestamp: root });
}

// ---------------------------------------------------------------- verify

/**
 * Verify a .ots file against the Bitcoin blockchain. Works for any .ots (BTCNotar or OpenTimestamps).
 *
 * @param {Buffer} buf - .ots file bytes
 * @param {object} opts
 * @param {string} [opts.hash] - expected SHA-256 of the document; must match the file
 * @param {object} opts.provider - needs fetchBlockAtHeight(height) -> { height, hash, time, merkleRoot }
 * @returns {Promise<object>} { valid, hash, blockHeight, blockHash, blockTime, date, pending, ... }
 */
export async function verifyOts(buf, { hash, provider } = {}) {
    let ots;
    try {
        ots = parseOts(buf);
    } catch (e) {
        return { valid: false, reason: "bad-ots-file", error: e.message };
    }
    if (ots.hashOp !== "sha256") return { valid: false, reason: "unsupported-hash", hashOp: ots.hashOp };
    if (hash && String(hash).toLowerCase() !== ots.hash) {
        return { valid: false, reason: "document-hash-mismatch", hash: ots.hash, documentHash: String(hash).toLowerCase() };
    }

    const atts = otsAttestations(ots.timestamp);
    const pending = atts.filter((a) => a.type === "pending").map((a) => a.uri);
    const bitcoin = atts.filter((a) => a.type === "bitcoin").sort((a, b) => a.height - b.height);

    let best = null;
    const failed = [];
    for (const a of bitcoin) {
        const block = await provider.fetchBlockAtHeight(a.height);
        if (block && reverseHex(block.merkleRoot) === a.msg) {
            best = { a, block };
            break; // lowest height = earliest proof
        }
        failed.push(a.height);
    }

    if (!best) {
        return {
            valid: false,
            reason: bitcoin.length ? "on-chain-data-mismatch" : pending.length ? "pending" : "no-bitcoin-attestation",
            hash: ots.hash,
            pending,
            ...(failed.length ? { failedHeights: failed } : {}),
        };
    }
    const { block } = best;
    return {
        valid: true,
        confirmed: true,
        hash: ots.hash,
        blockHeight: block.height,
        blockHash: block.hash,
        blockTime: block.time,
        date: block.time ? new Date(block.time * 1000).toISOString() : null,
        pending,
    };
}

// ---------------------------------------------------------------- OpenTimestamps calendars

function hostAllowed(uri, whitelist) {
    let u;
    try {
        u = new URL(uri);
    } catch {
        return false;
    }
    if (u.username || u.password) return false;
    // An entry with a scheme ("https://my.calendar:8443") must match the origin exactly (own calendars).
    if (whitelist.some((p) => /^https?:\/\//.test(p) && p.replace(/\/+$/, "") === u.origin)) return true;
    if (u.protocol !== "https:" || u.port) return false;
    return whitelist.some((p) => (p.startsWith("*.") ? u.hostname.endsWith(p.slice(1)) && u.hostname.length > p.length - 1 : u.hostname === p));
}

async function fetchBinary(url, { method = "GET", body, timeoutMs }) {
    const res = await fetch(url, {
        method,
        body,
        headers: { Accept: "application/vnd.opentimestamps.v1", "User-Agent": "btcnotar", ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
    });
    const data = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${method} ${url}`);
        err.status = res.status;
        throw err;
    }
    if (data.length > 10_000) throw new Error("calendar answer too big");
    return data;
}

/**
 * Send a hash to the public OpenTimestamps calendars (a second anchor, independent from BTCNotar).
 * Returns a "pending" .ots file. After a few hours call upgradeOts() to get the Bitcoin proof.
 * Only the hash (plus a random nonce) is sent. Like the official client.
 *
 * @returns {Promise<{ ots: Buffer, calendars: string[], errors: object[] }>}
 */
export async function stampOts(hashHex, { calendars = DEFAULT_OTS_CALENDARS, timeoutMs = 15_000, minCalendars = 1 } = {}) {
    const hash = String(hashHex).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("hash must be 64 hex chars");
    const root = newNode(Buffer.from(hash, "hex"));
    const tip = addOp(addOp(root, "append", crypto.randomBytes(16)), "sha256");

    const ok = [];
    const errors = [];
    await Promise.all(
        calendars.map(async (url) => {
            try {
                const data = await fetchBinary(`${url.replace(/\/+$/, "")}/digest`, { method: "POST", body: tip.msg, timeoutMs });
                mergeNode(tip, parseTimestamp(data, tip.msg));
                ok.push(url);
            } catch (e) {
                errors.push({ calendar: url, error: e.message });
            }
        }),
    );
    if (ok.length < minCalendars) throw new Error(`no OpenTimestamps calendar answered: ${errors.map((e) => e.error).join("; ")}`);
    return { ots: serializeOts({ hash, timestamp: root }), calendars: ok, errors };
}

/**
 * Ask the calendars for the finished Bitcoin proof of a pending .ots file.
 * Only calendars on OTS_CALENDAR_WHITELIST are contacted.
 *
 * @returns {Promise<{ ots: Buffer, changed: boolean, complete: boolean, pending: string[] }>}
 */
export async function upgradeOts(buf, { timeoutMs = 15_000, whitelist = OTS_CALENDAR_WHITELIST } = {}) {
    const ots = parseOts(buf);
    let changed = false;

    const jobs = [];
    const walk = (node) => {
        for (const a of node.attestations) if (a.type === "pending") jobs.push({ node, a });
        for (const o of node.ops) walk(o.stamp);
    };
    walk(ots.timestamp);

    const hasBitcoin = (n) => n.attestations.some((a) => a.type === "bitcoin") || n.ops.some((o) => hasBitcoin(o.stamp));
    // At most 8 calendar calls (a file could list many pending attestations).
    for (const { node, a } of jobs.filter((j) => hostAllowed(j.a.uri, whitelist)).slice(0, 8)) {
        try {
            const data = await fetchBinary(`${a.uri.replace(/\/+$/, "")}/timestamp/${node.msg.toString("hex")}`, { timeoutMs });
            const up = parseTimestamp(data, node.msg);
            if (!hasBitcoin(up)) continue;
            mergeNode(node, up);
            node.attestations = node.attestations.filter((x) => x !== a); // pending -> done
            changed = true;
        } catch {
            /* not ready yet, or calendar down: keep pending */
        }
    }

    const atts = otsAttestations(ots.timestamp);
    return {
        ots: changed ? serializeOts(ots) : Buffer.from(buf),
        changed,
        complete: atts.some((x) => x.type === "bitcoin"),
        pending: atts.filter((x) => x.type === "pending").map((x) => x.uri),
    };
}
