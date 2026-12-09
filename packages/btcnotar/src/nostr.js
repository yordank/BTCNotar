// Fast timestamp on Nostr ("Nostr stamp").
//
// About every minute a BTCNotar server takes the hashes it received since the last minute, builds the
// same Merkle tree as for Bitcoin (see merkle.js) and publishes the root in one signed Nostr event
// (kind 1906) on public relays. Each hash gets a stamp: its Merkle path + that event.
//
// What a stamp proves: the server's Nostr key signed the Merkle root at `created_at`, and (if `relays`
// is not empty) public relays received it then. This is a fast, signed timestamp, NOT a Bitcoin proof:
// you trust the server's key and the relays. About one hour later the same hash is in a Bitcoin
// transaction, and the Bitcoin proof file carries the stamp as `nostr`.
//
// No network and no secp256k1 package: safe for the light client.

import crypto from "node:crypto";
import { MerkleTree } from "./merkle.js";
import { verifySchnorr } from "./schnorr.js";

export const NOSTR_STAMP_KIND = 1906;
export const NOSTR_STAMP_FORMAT = "btcnotar-nostr";
export const NOSTR_STAMP_VERSION = 1;

const HEX64 = /^[0-9a-f]{64}$/;
const tagValue = (ev, name) => (Array.isArray(ev?.tags) ? ev.tags.find((t) => Array.isArray(t) && t[0] === name) : undefined);

/** NIP-01 event id: SHA-256 of [0, pubkey, created_at, kind, tags, content] as JSON. */
export function nostrEventId(ev) {
    const data = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

/** true if the event id is right and the BIP340 signature by `pubkey` is valid. */
export function verifyNostrEvent(ev) {
    if (!ev || typeof ev !== "object") return false;
    if (!HEX64.test(ev.pubkey || "") || !HEX64.test(ev.id || "")) return false;
    if (!Number.isInteger(ev.created_at) || !Number.isInteger(ev.kind) || !Array.isArray(ev.tags) || typeof ev.content !== "string") return false;
    if (nostrEventId(ev) !== ev.id) return false;
    return verifySchnorr(ev.id, ev.pubkey, ev.sig);
}

/**
 * The unsigned event for one minute of hashes. The server signs it with its Nostr key.
 * @param {object} o
 * @param {string} o.merkleRoot   root of the minute's Merkle tree (hex)
 * @param {number} o.count        number of hashes in the tree
 * @param {string} [o.prev]       id of the previous stamp event (a chain: gaps and rewrites show)
 * @param {{height:number, hash:string}} [o.block]  latest Bitcoin block: the event was made after it
 * @param {string} [o.server]     server URL, for people who see the event in a client
 */
export function nostrStampTemplate({ merkleRoot, count, prev, block, server } = {}) {
    if (!HEX64.test(String(merkleRoot || ""))) throw new Error("merkleRoot must be 64 hex chars");
    const n = Number(count) || 0;
    const about = `BTCNotar timestamp: Merkle root of ${n} SHA-256 hash${n === 1 ? "" : "es"}. Also written to Bitcoin in about one hour.`;
    const tags = [
        ["merkle", merkleRoot],
        ["count", String(n)],
    ];
    if (block && Number.isInteger(block.height) && HEX64.test(String(block.hash || ""))) tags.push(["block", String(block.height), block.hash]);
    if (HEX64.test(String(prev || ""))) tags.push(["prev", prev]);
    tags.push(["alt", about + (server ? ` ${server}` : "")], ["t", "timestamp"]);
    return { kind: NOSTR_STAMP_KIND, content: about, tags };
}

/**
 * The stamp for one hash: its Merkle path to the root in `event`.
 * @param {object} o
 * @param {string} o.hash        the document hash (one of `leaves`)
 * @param {string[]|MerkleTree} o.leaves  all hashes of that minute, in tree order (or the tree)
 * @param {object} o.event       the signed Nostr event
 * @param {string[]} [o.relays]  relays that accepted the event
 * @param {string} [o.server]
 */
export function toNostrStamp({ hash, leaves, event, relays = [], server = null }) {
    const tree = leaves instanceof MerkleTree ? leaves : new MerkleTree(leaves);
    const h = String(hash).toLowerCase();
    const proof = tree.getProofForHash(h);
    const root = tagValue(event, "merkle")?.[1];
    if (root !== tree.root) throw new Error("event does not commit to this Merkle tree");
    return {
        format: NOSTR_STAMP_FORMAT,
        version: NOSTR_STAMP_VERSION,
        hash: h,
        merkleRoot: tree.root,
        proof,
        event: { id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: event.sig },
        relays: [...relays],
        date: new Date(event.created_at * 1000).toISOString(),
        server,
    };
}

/** Check the shape of a stamp. Throws with a clear message if it is wrong. */
export function checkNostrStamp(obj) {
    if (!obj || obj.format !== NOSTR_STAMP_FORMAT) throw new Error("not a btcnotar Nostr stamp");
    if (obj.version !== NOSTR_STAMP_VERSION) throw new Error(`unsupported Nostr stamp version: ${obj.version}`);
    if (!HEX64.test(obj.hash || "")) throw new Error("Nostr stamp: bad hash");
    if (!HEX64.test(obj.merkleRoot || "")) throw new Error("Nostr stamp: bad merkleRoot");
    if (!Array.isArray(obj.proof)) throw new Error("Nostr stamp: bad proof");
    if (!obj.event || typeof obj.event !== "object") throw new Error("Nostr stamp: no event");
    return obj;
}

/**
 * Verify a stamp offline (no network): event id + signature, root in the event, Merkle path.
 * @param {object} stamp
 * @param {object} [opts]
 * @param {string} [opts.hash]    expected document hash
 * @param {string} [opts.pubkey]  expected signer (hex). Without it, check `pubkey` in the result yourself
 *                                (BTCNotar's key: GET <server>/api/nostr or NIP-05 btcnotar@btcnotar.com).
 * @returns {{ valid: boolean, reason?: string, level: "nostr", hash, date, time, eventId, pubkey, relays, afterBlock }}
 */
export function verifyNostrStamp(stamp, { hash, pubkey } = {}) {
    const base = { level: "nostr" };
    try {
        checkNostrStamp(stamp);
    } catch (e) {
        return { ...base, valid: false, reason: "bad-stamp", error: e.message };
    }
    const ev = stamp.event;
    const out = {
        ...base,
        hash: stamp.hash,
        eventId: ev.id ?? null,
        pubkey: ev.pubkey ?? null,
        time: Number.isInteger(ev.created_at) ? ev.created_at : null,
        date: Number.isInteger(ev.created_at) ? new Date(ev.created_at * 1000).toISOString() : null,
        relays: Array.isArray(stamp.relays) ? stamp.relays : [],
    };
    const blk = tagValue(ev, "block");
    out.afterBlock = blk && HEX64.test(blk[2] || "") ? { height: Number(blk[1]), hash: blk[2] } : null;

    if (hash && String(hash).toLowerCase() !== stamp.hash) return { ...out, valid: false, reason: "document-hash-mismatch", documentHash: String(hash).toLowerCase() };
    if (ev.kind !== NOSTR_STAMP_KIND) return { ...out, valid: false, reason: "wrong-event-kind" };
    if (!verifyNostrEvent(ev)) return { ...out, valid: false, reason: "bad-nostr-signature" };
    if (tagValue(ev, "merkle")?.[1] !== stamp.merkleRoot) return { ...out, valid: false, reason: "root-not-in-event" };
    if (!MerkleTree.verifyProof(stamp.hash, stamp.proof, stamp.merkleRoot)) return { ...out, valid: false, reason: "merkle-proof-mismatch" };
    if (pubkey && String(pubkey).toLowerCase() !== ev.pubkey) return { ...out, valid: false, reason: "unknown-signer" };
    return { ...out, valid: true };
}
