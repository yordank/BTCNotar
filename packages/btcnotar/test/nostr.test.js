// Fast timestamp on Nostr: event id, BIP340 check (pure JS), stamps, proof files.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as ecc from "tiny-secp256k1";
import { verifySchnorr } from "../src/schnorr.js";
import {
    nostrEventId,
    verifyNostrEvent,
    nostrStampTemplate,
    toNostrStamp,
    verifyNostrStamp,
    verifyProofFile,
    writeProofFile,
    toProofFile,
    MerkleTree,
    NOSTR_STAMP_KIND,
    sha256Hex,
} from "../index.js";

const hex = (b) => Buffer.from(b).toString("hex");
const SK = Buffer.from("11".repeat(32), "hex");
const PK = hex(ecc.xOnlyPointFromScalar(SK));

function sign(tmpl, sk = SK, created_at = 1765288260) {
    const ev = { pubkey: hex(ecc.xOnlyPointFromScalar(sk)), created_at, kind: tmpl.kind, tags: tmpl.tags, content: tmpl.content };
    ev.id = nostrEventId(ev);
    ev.sig = hex(ecc.signSchnorr(Buffer.from(ev.id, "hex"), sk, Buffer.alloc(32)));
    return ev;
}

const leaves = ["a", "b", "c", "d", "e"].map((s) => sha256Hex(s));
const tree = new MerkleTree(leaves);
const block = { height: 927000, hash: "00".repeat(4) + "ab".repeat(28) };

function makeStamp(hash = leaves[2], extra = {}) {
    const ev = sign(nostrStampTemplate({ merkleRoot: tree.root, count: leaves.length, prev: "cd".repeat(32), block, server: "https://www.btcnotar.com", ...extra }));
    return toNostrStamp({ hash, leaves, event: ev, relays: ["wss://relay.test"], server: "https://www.btcnotar.com" });
}

test("schnorr: BIP340 test vector 0 and random signatures from tiny-secp256k1", () => {
    // BIP340 test-vectors.csv, index 0
    const pub = "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
    const sig = "e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0";
    assert.equal(verifySchnorr("00".repeat(32), pub, sig), true);
    assert.equal(verifySchnorr("01" + "00".repeat(31), pub, sig), false);

    for (let i = 0; i < 20; i++) {
        let sk;
        do sk = crypto.randomBytes(32);
        while (!ecc.isPrivate(sk));
        const msg = crypto.randomBytes(32);
        const pk = hex(ecc.xOnlyPointFromScalar(sk));
        const s = hex(ecc.signSchnorr(msg, sk, crypto.randomBytes(32)));
        assert.equal(verifySchnorr(hex(msg), pk, s), true);
        const badSig = s.slice(0, 100) + (s[100] === "0" ? "1" : "0") + s.slice(101);
        assert.equal(verifySchnorr(hex(msg), pk, badSig), false);
    }
    // junk never throws
    assert.equal(verifySchnorr("zz", pub, sig), false);
    assert.equal(verifySchnorr("00".repeat(32), "ff".repeat(32), sig), false);
    assert.equal(verifySchnorr("00".repeat(32), pub, "ff".repeat(64)), false);
});

test("nostr event id + signature check", () => {
    const ev = sign({ kind: 1, tags: [["t", "x"]], content: "héllo \"quoted\"\n" });
    assert.equal(verifyNostrEvent(ev), true);
    assert.equal(verifyNostrEvent({ ...ev, content: "changed" }), false);
    assert.equal(verifyNostrEvent({ ...ev, created_at: ev.created_at + 1 }), false);
    const other = sign({ kind: 1, tags: [], content: "x" }, Buffer.from("22".repeat(32), "hex"));
    assert.equal(verifyNostrEvent({ ...ev, sig: other.sig }), false);
    assert.equal(verifyNostrEvent(null), false);
});

test("stamp template: kind 1906, root, count, block, prev", () => {
    const t = nostrStampTemplate({ merkleRoot: tree.root, count: 5, prev: "cd".repeat(32), block });
    assert.equal(t.kind, NOSTR_STAMP_KIND);
    assert.deepEqual(t.tags.find((x) => x[0] === "merkle"), ["merkle", tree.root]);
    assert.deepEqual(t.tags.find((x) => x[0] === "count"), ["count", "5"]);
    assert.deepEqual(t.tags.find((x) => x[0] === "block"), ["block", "927000", block.hash]);
    assert.deepEqual(t.tags.find((x) => x[0] === "prev"), ["prev", "cd".repeat(32)]);
    assert.ok(t.tags.find((x) => x[0] === "alt"));
    // no block / no prev: no tags for them
    const t2 = nostrStampTemplate({ merkleRoot: tree.root, count: 1 });
    assert.equal(t2.tags.find((x) => x[0] === "block"), undefined);
    assert.equal(t2.tags.find((x) => x[0] === "prev"), undefined);
    assert.throws(() => nostrStampTemplate({ merkleRoot: "xx", count: 1 }));
});

test("verifyNostrStamp: valid stamp for every leaf", () => {
    for (const h of leaves) {
        const r = verifyNostrStamp(makeStamp(h), { hash: h, pubkey: PK });
        assert.equal(r.valid, true, h);
        assert.equal(r.level, "nostr");
        assert.equal(r.pubkey, PK);
        assert.equal(r.date, "2025-12-09T13:51:00.000Z");
        assert.deepEqual(r.afterBlock, block);
        assert.deepEqual(r.relays, ["wss://relay.test"]);
    }
});

test("verifyNostrStamp: every kind of tampering fails", () => {
    const s = makeStamp();
    const clone = () => JSON.parse(JSON.stringify(s));
    const reason = (st, opts) => verifyNostrStamp(st, opts).reason;

    assert.equal(reason(s, { hash: leaves[0] }), "document-hash-mismatch");
    assert.equal(reason(s, { pubkey: "22".repeat(32) }), "unknown-signer");

    let t = clone();
    t.event.created_at -= 3600; // back-dated
    assert.equal(reason(t), "bad-nostr-signature");

    t = clone();
    t.merkleRoot = "ee".repeat(32);
    assert.equal(reason(t), "root-not-in-event");

    t = clone();
    t.hash = leaves[3]; // proof of another leaf
    assert.equal(reason(t), "merkle-proof-mismatch");

    t = clone();
    t.proof[0].hash = "00".repeat(32);
    assert.equal(reason(t), "merkle-proof-mismatch");

    // a valid event of another kind with the same root
    const ev = sign({ ...nostrStampTemplate({ merkleRoot: tree.root, count: 5 }), kind: 1 });
    t = clone();
    t.event = ev;
    assert.equal(reason(t), "wrong-event-kind");

    assert.equal(reason({ format: "btcnotar-proof" }), "bad-stamp");
});

test("toNostrStamp refuses an event for another tree", () => {
    const ev = sign(nostrStampTemplate({ merkleRoot: "ee".repeat(32), count: 1 }));
    assert.throws(() => toNostrStamp({ hash: leaves[0], leaves, event: ev }), /does not commit/);
    const good = sign(nostrStampTemplate({ merkleRoot: tree.root, count: 5 }));
    assert.throws(() => toNostrStamp({ hash: sha256Hex("not in tree"), leaves, event: good }), /not found/);
});

test("proof files: a stamp file verifies offline; a Bitcoin proof file keeps its stamp", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-nostr-"));
    const stamp = makeStamp();
    const file = path.join(dir, "doc.txt.btcnotar.json");
    writeProofFile(file, stamp);
    const r = await verifyProofFile(file, { hash: leaves[2], nostrPubkey: PK });
    assert.equal(r.valid, true);
    assert.equal(r.level, "nostr");
    assert.equal((await verifyProofFile(file, { hash: leaves[0] })).reason, "document-hash-mismatch");

    // Bitcoin proof file carries the stamp; only a full stamp is kept
    const record = { hash: leaves[2], merkleRoot: "aa".repeat(32), proof: [], txid: "bb".repeat(32), nostr: stamp };
    assert.deepEqual(toProofFile(record).nostr, stamp);
    assert.equal(toProofFile({ ...record, nostr: { status: "stamped" } }).nostr, undefined);
    assert.equal("nostr" in toProofFile({ ...record, nostr: undefined }), false);

    // the stamp in a Bitcoin proof file is checked too (the Bitcoin part decides `valid`)
    const fakeChain = { fetchTransaction: async () => null };
    const out = await verifyProofFile(toProofFile(record), { provider: fakeChain });
    assert.equal(out.valid, false); // tx not found on our fake chain
    assert.equal(out.nostr.valid, true);
});
