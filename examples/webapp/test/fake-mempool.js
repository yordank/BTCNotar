// Fake mempool.space API for the end-to-end tests (no tests in this file).
import http from "node:http";
import * as bitcoin from "bitcoinjs-lib";

// Fake mempool.space: one UTXO, fixed fee, accepts any tx and "confirms" it.
export function fakeMempool() {
    const txs = new Map();
    const raws = new Map();
    let lastTxid = null;
    return http.createServer(async (req, res) => {
        const json = (code, body) => {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        let raw = "";
        for await (const c of req) raw += c;
        if (/^\/api\/address\/[^/]+\/utxo$/.test(req.url)) {
            return json(200, [{ txid: "f".repeat(64), vout: 0, value: 100000, status: { confirmed: true } }]);
        }
        if (req.url === "/api/v1/fees/recommended") return json(200, { halfHourFee: 5 });
        if (req.method === "POST" && req.url === "/api/tx") {
            const tx = bitcoin.Transaction.fromHex(raw.trim());
            raws.set(tx.getId(), raw.trim());
            lastTxid = tx.getId();
            txs.set(tx.getId(), tx.outs.map((o) => ({ scriptpubkey: Buffer.from(o.script).toString("hex"), value: Number(o.value) })));
            res.writeHead(200, { "content-type": "text/plain" });
            return res.end(tx.getId());
        }
        // For .ots: every tx is alone in block 920001 (block Merkle root = txid).
        const hx = req.url.match(/^\/api\/tx\/([0-9a-f]{64})\/hex$/);
        if (hx && raws.has(hx[1])) {
            res.writeHead(200, { "content-type": "text/plain" });
            return res.end(raws.get(hx[1]));
        }
        const mp = req.url.match(/^\/api\/tx\/([0-9a-f]{64})\/merkle-proof$/);
        if (mp && raws.has(mp[1])) return json(200, { block_height: 920001, merkle: [], pos: 0 });
        if (req.url === "/api/block-height/920001") {
            res.writeHead(200, { "content-type": "text/plain" });
            return res.end("b".repeat(64));
        }
        // Latest block (for "now" and the Nostr stamps): block 920001
        if (req.url === "/api/blocks/tip/hash") {
            res.writeHead(200, { "content-type": "text/plain" });
            return res.end("b".repeat(64));
        }
        if (req.url === `/api/block/${"b".repeat(64)}`) return json(200, { id: "b".repeat(64), height: 920001, timestamp: 1762430000, merkle_root: lastTxid });
        const m = req.url.match(/^\/api\/tx\/([0-9a-f]{64})$/);
        if (m) {
            const vout = txs.get(m[1]);
            if (!vout) {
                res.writeHead(404);
                return res.end("Transaction not found");
            }
            return json(200, { txid: m[1], status: { confirmed: true, block_height: 920001, block_hash: "b".repeat(64), block_time: 1762430000 }, vout });
        }
        res.writeHead(404);
        res.end("not found");
    });
}
