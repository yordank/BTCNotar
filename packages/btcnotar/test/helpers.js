// Shared test helpers: random testnet key and an in-memory chain.
import crypto from "node:crypto";
import * as bitcoin from "bitcoinjs-lib";
import * as ecc from "tiny-secp256k1";
import { ECPairFactory } from "ecpair";

bitcoin.initEccLib(ecc);
const ECPair = ECPairFactory(ecc);

export function sha256hex(s) {
    return crypto.createHash("sha256").update(s).digest("hex");
}

export function testWif() {
    const keyPair = ECPair.makeRandom({ network: bitcoin.networks.testnet, rng: (n) => crypto.randomBytes(n) });
    return keyPair.toWIF();
}

/**
 * Minimal in-memory chain simulator implementing the same interface as
 * MempoolProvider, so settle()/verify() can be exercised end-to-end
 * without any network access.
 */
export class FakeProvider {
    constructor() {
        this.broadcasted = new Map(); // txid -> { rawHex, vout, confirmed }
    }

    async fetchUtxos() {
        return [{ txid: "f".repeat(64), vout: 0, value: 100000 }];
    }

    async fetchFeeRateSatVb() {
        return 5;
    }

    async broadcastTx(rawHex) {
        const tx = bitcoin.Transaction.fromHex(rawHex);
        const txid = tx.getId();
        this.broadcasted.set(txid, {
            vout: tx.outs.map((o) => ({ scriptpubkey: Buffer.from(o.script).toString("hex"), value: Number(o.value) })),
        });
        return txid;
    }

    async fetchTransaction(txid) {
        const tx = this.broadcasted.get(txid);
        if (!tx) return null;
        return {
            txid,
            confirmed: true,
            blockHeight: 900000,
            blockHash: "b".repeat(64),
            blockTime: 1750000000,
            vout: tx.vout,
        };
    }
}


const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const sha256d = (b) => sha256(sha256(b));
const rev = (hex) => Buffer.from(hex, "hex").reverse().toString("hex");

/**
 * FakeProvider + real raw transactions + a real Bitcoin block Merkle tree
 * (double SHA-256, odd last item doubled), with mempool.space-style answers.
 */
export class FakeBlockchain extends FakeProvider {
    constructor() {
        super();
        this.raw = new Map();
        this.blocks = new Map(); // height -> { hash, time, merkleRoot, txids }
    }
    async broadcastTx(rawHex) {
        const txid = await super.broadcastTx(rawHex);
        this.raw.set(txid, rawHex);
        return txid;
    }
    /** Put `txid` in a block at `height` together with `others` random transactions. */
    mine(txid, height, others = 6, index = 3) {
        const txids = Array.from({ length: others }, () => crypto.randomBytes(32).toString("hex"));
        txids.splice(Math.min(index, txids.length), 0, txid);
        let level = txids.map((t) => Buffer.from(rev(t), "hex"));
        while (level.length > 1) {
            if (level.length % 2) level.push(level[level.length - 1]);
            const next = [];
            for (let i = 0; i < level.length; i += 2) next.push(sha256d(Buffer.concat([level[i], level[i + 1]])));
            level = next;
        }
        this.blocks.set(height, { hash: crypto.randomBytes(32).toString("hex"), time: 1764000000, merkleRoot: rev(level[0].toString("hex")), txids });
        this.inBlock = { txid, height };
    }
    async fetchRawTransaction(txid) {
        return this.raw.get(txid);
    }
    async fetchMerkleProof(txid) {
        for (const [height, b] of this.blocks) {
            const pos = b.txids.indexOf(txid);
            if (pos < 0) continue;
            // branch, display (reversed) order like electrs
            const merkle = [];
            let level = b.txids.map((t) => Buffer.from(rev(t), "hex"));
            let p = pos;
            while (level.length > 1) {
                if (level.length % 2) level.push(level[level.length - 1]);
                merkle.push(Buffer.from(level[p ^ 1]).reverse().toString("hex"));
                const next = [];
                for (let i = 0; i < level.length; i += 2) next.push(sha256d(Buffer.concat([level[i], level[i + 1]])));
                level = next;
                p >>= 1;
            }
            return { block_height: height, merkle, pos };
        }
        return null;
    }
    async fetchBlockAtHeight(height) {
        const b = this.blocks.get(height);
        return b ? { height, hash: b.hash, time: b.time, merkleRoot: b.merkleRoot } : null;
    }
}

