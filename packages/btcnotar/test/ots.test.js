import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import * as bitcoin from "bitcoinjs-lib";
import { BTCNotar } from "../src/notary.js";
import { MemoryStore } from "../src/store.js";
import { toProofFile } from "../src/prooffile.js";
import { proofToOts, verifyOts, parseOts, serializeOts, otsInfo, stampOts, upgradeOts, parseTimestamp } from "../src/ots.js";
import { stripWitness } from "../src/ots.js";
import { FakeBlockchain, testWif, sha256hex } from "./helpers.js";

const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const sha256d = (b) => sha256(sha256(b));
const rev = (hex) => Buffer.from(hex, "hex").reverse().toString("hex");

async function anchored(texts = ["a", "b", "c", "d", "e"]) {
    const provider = new FakeBlockchain();
    const notary = new BTCNotar({ wif: testWif(), network: "testnet", store: new MemoryStore(), provider });
    for (const t of texts) await notary.addHash(sha256hex(t));
    const batch = await notary.settle();
    provider.mine(batch.txid, 925000);
    return { provider, notary, batch };
}

test("stripWitness gives the bytes of the txid", async () => {
    const { provider, batch } = await anchored(["x"]);
    const raw = provider.raw.get(batch.txid);
    assert.ok(bitcoin.Transaction.fromHex(raw).hasWitnesses(), "test tx is segwit");
    const legacy = stripWitness(raw);
    assert.equal(sha256d(legacy).reverse().toString("hex"), batch.txid);
    assert.deepEqual(stripWitness(legacy.toString("hex")), legacy); // no witness: unchanged
});

test("proofToOts -> verifyOts: valid, same block as the BTCNotar proof", async () => {
    const { provider, notary } = await anchored();
    for (const t of ["a", "c", "e"]) {
        const h = sha256hex(t);
        const pf = toProofFile(await notary.getProof(h), { network: "testnet" });
        const ots = await proofToOts(pf, { provider });
        assert.ok(ots.subarray(0, 31).equals(Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294", "hex")));

        const info = otsInfo(ots);
        assert.equal(info.hash, h);
        assert.deepEqual(info.bitcoin, [925000]);
        assert.deepEqual(info.pending, []);

        const v = await verifyOts(ots, { provider, hash: h });
        assert.equal(v.valid, true, JSON.stringify(v));
        assert.equal(v.blockHeight, 925000);
        assert.equal(v.date, new Date(1764000000 * 1000).toISOString());

        // parse -> serialize gives the same bytes
        assert.ok(serializeOts(parseOts(ots)).equals(ots));
    }
});

test("verifyOts: wrong document, changed file, wrong block", async () => {
    const { provider, notary } = await anchored();
    const h = sha256hex("b");
    const ots = await proofToOts(await notary.getProof(h), { provider });

    assert.equal((await verifyOts(ots, { provider, hash: sha256hex("other") })).reason, "document-hash-mismatch");
    assert.equal((await verifyOts(Buffer.from("hello"), { provider })).reason, "bad-ots-file");

    const bad = Buffer.from(ots);
    bad[60] ^= 0xff; // change a byte inside the ops
    const r = await verifyOts(bad, { provider });
    assert.equal(r.valid, false);

    provider.blocks.get(925000).merkleRoot = "00".repeat(32);
    assert.equal((await verifyOts(ots, { provider })).reason, "on-chain-data-mismatch");
});

test("proofToOts: refuses bad proofs and unconfirmed transactions", async () => {
    const { provider, notary, batch } = await anchored();
    const rec = await notary.getProof(sha256hex("a"));
    await assert.rejects(proofToOts({ ...rec, merkleRoot: "11".repeat(32) }, { provider }), /merkle-proof-mismatch/);
    await assert.rejects(proofToOts({ ...rec, hash: sha256hex("zzz") }, { provider }), /merkle-proof-mismatch/);
    provider.blocks.clear();
    await assert.rejects(proofToOts(rec, { provider }), /not in a block/);
    assert.ok(batch.txid);
});

test("proofToOts: one-hash batch and tx at the last position of an odd block", async () => {
    const provider = new FakeBlockchain();
    const notary = new BTCNotar({ wif: testWif(), network: "testnet", store: new MemoryStore(), provider });
    const h = sha256hex("only one");
    await notary.addHash(h);
    const batch = await notary.settle();
    provider.mine(batch.txid, 925001, 4, 4); // 5 txs, ours last (paired with itself)
    const ots = await proofToOts(await notary.getProof(h), { provider });
    assert.equal((await verifyOts(ots, { provider, hash: h })).valid, true);
});

// ---- calendars (a fake OpenTimestamps calendar on localhost)

function fakeCalendar() {
    const done = new Map(); // commitment hex -> timestamp bytes
    const server = http.createServer(async (req, res) => {
        let body = Buffer.alloc(0);
        for await (const c of req) body = Buffer.concat([body, c]);
        if (req.method === "POST" && req.url === "/digest") {
            // answer: append(8 bytes) sha256 -> pending at this calendar
            const nonce = crypto.randomBytes(8);
            const uri = server.uri;
            const ts = Buffer.concat([Buffer.from([0xf0, 8]), nonce, Buffer.from([0x08, 0x00]), Buffer.from("83dfe30d2ef90c8e", "hex"), Buffer.from([uri.length + 1, uri.length]), Buffer.from(uri)]);
            const commitment = sha256(Buffer.concat([body, nonce]));
            server.commitments.push(commitment.toString("hex"));
            res.writeHead(200);
            return res.end(ts);
        }
        const m = req.url.match(/^\/timestamp\/([0-9a-f]+)$/);
        if (m && done.has(m[1])) {
            res.writeHead(200);
            return res.end(done.get(m[1]));
        }
        res.writeHead(404);
        res.end("Pending confirmation in Bitcoin blockchain");
    });
    server.commitments = [];
    server.done = done;
    return new Promise((r) => server.listen(0, "127.0.0.1", () => {
        server.uri = `http://127.0.0.1:${server.address().port}`;
        r(server);
    }));
}

test("stampOts: pending .ots from the calendars; upgradeOts only calls whitelisted calendars", async () => {
    const cal = await fakeCalendar();
    try {
        const h = sha256hex("dual anchor");
        const { ots, calendars } = await stampOts(h, { calendars: [cal.uri, "http://127.0.0.1:1"] });
        assert.deepEqual(calendars, [cal.uri]);
        const info = otsInfo(ots);
        assert.equal(info.hash, h);
        assert.deepEqual(info.pending, [cal.uri]);
        assert.equal((await verifyOts(ots, { provider: new FakeBlockchain() })).reason, "pending");

        // The calendar is not on the whitelist (http, localhost): no request, stays pending.
        const before = cal.commitments.length;
        const up0 = await upgradeOts(ots);
        assert.equal(up0.changed, false);
        assert.equal(cal.commitments.length, before);

        // Calendar has the Bitcoin proof now: sha256 -> bitcoin attestation at height 925010
        const commitment = cal.commitments[0];
        const tsBytes = Buffer.concat([Buffer.from([0x08, 0x00]), Buffer.from("0588960d73d71901", "hex"), Buffer.from([3, 0xd2, 0xba, 0x38])]);
        cal.done.set(commitment, tsBytes);
        // Host only: http is never allowed
        assert.equal((await upgradeOts(ots, { whitelist: ["127.0.0.1"] })).changed, false);
        // Exact origin (own calendar): upgraded to a Bitcoin proof
        const up = await upgradeOts(ots, { whitelist: [cal.uri] });
        assert.equal(up.changed, true);
        assert.equal(up.complete, true);
        assert.deepEqual(up.pending, []);
        assert.deepEqual(otsInfo(up.ots).bitcoin, [925010]);
        assert.equal(otsInfo(up.ots).hash, h);

        // The answer itself is a valid timestamp
        const node = parseTimestamp(tsBytes, Buffer.from(commitment, "hex"));
        assert.equal(node.ops[0].stamp.attestations[0].height, 925010);
    } finally {
        cal.close();
    }
});

test("stampOts: fails when no calendar answers", async () => {
    await assert.rejects(stampOts(sha256hex("x"), { calendars: ["http://127.0.0.1:1"], timeoutMs: 2000 }), /no OpenTimestamps calendar answered/);
    await assert.rejects(stampOts("nothex", {}), /64 hex/);
});

// The official OpenTimestamps example "hello-world.txt.ots" (block 358391), checked
// against the real header of that block (merkle_root from mempool.space).
const HELLO_WORLD_OTS = "004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294010803ba204e50d126e4674c005e04d82e84c21366780af1f43bd54a37816b6ab34003f1c8010100000001e482f9d32ecc3ba657b69d898010857b54457a90497982ff56f97c4ec58e6f98010000006b483045022100b253add1d1cf90844338a475a04ff13fc9e7bd242b07762dea07f5608b2de367022000b268ca9c3342b3769cdd062891317cdcef87aac310b6855e9d93898ebbe8ec0121020d8e4d107d2b339b0050efdd4b4a09245aa056048f125396374ea6a2ab0709c6ffffffff026533e605000000001976a9140bf057d40fbba6744862515f5b55a2310de5772f88aca0860100000000001976a914f00688ac000000000808f120a987f716c533913c314c78e35d35884cac943fa42cac49d2b2c69f4003f85f880808f120dec55b3487e1e3f722a49b55a7783215862785f4a3acb392846019f71dc64a9d0808f120b2ca18f485e080478e025dab3d464b416c0e1ecb6629c9aefce8c8214d0424320808f02011b0e90661196ff4b0813c3eda141bab5e91604837bdf7a0c9df37db0e3a11980808f020c34bc1a4a1093ffd148c016b1e664742914e939efabe4d3d356515914b26d9e20808f020c3e6e7c38c69f6af24c2be34ebac48257ede61ec0a21b9535e4443277be306460808f1200798bf8606e00024e5d5d54bf0c960f629dfb9dad69157455b6f2652c0e8de810808f0203f9ada6d60baa244006bb0aad51448ad2fafb9d4b6487a0999cff26b91f0f5360808f120c703019e959a8dd3faef7489bb328ba485574758e7091f01464eb65872c975c80808f020cbfefff513ff84b915e3fed6f9d799676630f8364ea2a6c7557fad94a5b5d7880808f1200be23709859913babd4460bbddf8ed213e7c8773a4b1face30f8acfdf093b7050808000588960d73d7190103f7ef15";

test("verifyOts: real OpenTimestamps file (hello-world.txt.ots)", async () => {
    const buf = Buffer.from(HELLO_WORLD_OTS, "hex");
    assert.ok(serializeOts(parseOts(buf)).equals(buf), "parse -> serialize is byte-exact");
    const provider = {
        async fetchBlockAtHeight(h) {
            assert.equal(h, 358391);
            return { height: h, hash: "000000000000000003e892881a8cdcdc117c06d444057c98b6f04a9ee75a2319", time: 1432827678, merkleRoot: "8a1b66ecb7cbd07d8139a7e7d7f2c41aab1f5009b8364aaf61d03ad245e47e00" };
        },
    };
    const v = await verifyOts(buf, { provider, hash: sha256hex("Hello World!\n") });
    assert.equal(v.valid, true, JSON.stringify(v));
    assert.equal(v.blockHeight, 358391);
    assert.equal(v.date, "2015-05-28T15:41:18.000Z");
});
