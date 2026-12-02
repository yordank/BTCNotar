// CLI "ots" / "verify-ots" / "ots-info" with the real MempoolProvider against a fake mempool.space API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BTCNotar } from "../src/notary.js";
import { MemoryStore } from "../src/store.js";
import { toProofFile, writeProofFile } from "../src/prooffile.js";
import { MempoolProvider } from "../src/chain.js";
import { FakeBlockchain, sha256hex, testWif } from "./helpers.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "cli.js");
let server, api, chain, notary, dir;

before(async () => {
    chain = new FakeBlockchain();
    notary = new BTCNotar({ wif: testWif(), network: "testnet", store: new MemoryStore(), provider: chain });
    server = http.createServer(async (req, res) => {
        const send = (code, body, type = "application/json") => {
            res.writeHead(code, { "content-type": type });
            res.end(type === "application/json" ? JSON.stringify(body) : String(body));
        };
        let m;
        if ((m = req.url.match(/^\/api\/tx\/([0-9a-f]{64})\/hex$/))) {
            const raw = await chain.fetchRawTransaction(m[1]);
            return raw ? send(200, raw, "text/plain") : send(404, "Transaction not found", "text/plain");
        }
        if ((m = req.url.match(/^\/api\/tx\/([0-9a-f]{64})\/merkle-proof$/))) {
            const p = await chain.fetchMerkleProof(m[1]);
            return p ? send(200, p) : send(400, "Transaction not confirmed", "text/plain");
        }
        if ((m = req.url.match(/^\/api\/block-height\/(\d+)$/))) {
            const b = await chain.fetchBlockAtHeight(Number(m[1]));
            return b ? send(200, b.hash, "text/plain") : send(404, "Block not found", "text/plain");
        }
        if ((m = req.url.match(/^\/api\/block\/([0-9a-f]{64})$/))) {
            for (const [height, b] of chain.blocks) {
                if (b.hash === m[1]) return send(200, { id: b.hash, height, timestamp: b.time, merkle_root: b.merkleRoot });
            }
            return send(404, "Block not found", "text/plain");
        }
        send(404, "not found", "text/plain");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    api = `http://127.0.0.1:${server.address().port}/api`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "btcnotar-ots-"));
});

after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function cli(args) {
    return new Promise((resolve) => {
        execFile(process.execPath, [CLI, ...args], { env: { ...process.env, BTCNOTAR_MEMPOOL_API: api, BTCNOTAR_NETWORK: "testnet" }, cwd: dir }, (err, stdout, stderr) =>
            resolve({ code: err ? err.code : 0, stdout, stderr }),
        );
    });
}

test("MempoolProvider: new chain methods read the mempool.space API", async () => {
    const p = new MempoolProvider({ apiBase: api });
    assert.equal(await p.fetchMerkleProof("00".repeat(32)), null);
    assert.equal(await p.fetchBlockAtHeight(1), null);
});

test("CLI: ots -> ots-info -> verify-ots (with and without the document)", async () => {
    const doc = path.join(dir, "contract.txt");
    fs.writeFileSync(doc, "contract text");
    const h = sha256hex("contract text");
    await notary.addHash(h);
    await notary.addHash(sha256hex("other"));
    const batch = await notary.settle();
    chain.mine(batch.txid, 925100);

    const proofPath = path.join(dir, "contract.txt.btcnotar.json");
    writeProofFile(proofPath, toProofFile(await notary.getProof(h), { network: "testnet" }));

    const made = await cli(["ots", proofPath]);
    assert.equal(made.code, 0, made.stderr);
    const otsPath = path.join(dir, "contract.txt.ots");
    assert.ok(fs.existsSync(otsPath), made.stdout);

    const info = await cli(["ots-info", otsPath]);
    assert.deepEqual(JSON.parse(info.stdout).bitcoin, [925100]);

    const ok = await cli(["verify-ots", otsPath, "--doc", doc]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(ok.stdout).blockHeight, 925100);

    fs.writeFileSync(doc, "changed");
    const bad = await cli(["verify-ots", otsPath, "--doc", doc]);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).reason, "document-hash-mismatch");
});
