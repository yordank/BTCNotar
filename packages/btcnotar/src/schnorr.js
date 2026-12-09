// BIP340 Schnorr signature check (secp256k1), verify only, pure JavaScript (BigInt).
// Used to check Nostr event signatures in the light client without loading secp256k1.
// Verification handles only public data, so it does not need to be constant-time.

import crypto from "node:crypto";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n, 1n];
const INF = [0n, 1n, 0n];

const mod = (a, m = P) => {
    const r = a % m;
    return r >= 0n ? r : r + m;
};

function powmod(b, e, m = P) {
    let r = 1n;
    b = mod(b, m);
    while (e > 0n) {
        if (e & 1n) r = (r * b) % m;
        b = (b * b) % m;
        e >>= 1n;
    }
    return r;
}

// Jacobian coordinates [X, Y, Z]; Z = 0 is the point at infinity. Curve: y^2 = x^3 + 7 (a = 0).
function dbl([X, Y, Z]) {
    if (Z === 0n || Y === 0n) return INF;
    const YY = (Y * Y) % P;
    const S = (4n * X * YY) % P;
    const M = (3n * X * X) % P;
    const X3 = mod(M * M - 2n * S);
    const Y3 = mod(M * (S - X3) - 8n * YY * YY);
    return [X3, Y3, (2n * Y * Z) % P];
}

function add(p1, p2) {
    const [X1, Y1, Z1] = p1;
    const [X2, Y2, Z2] = p2;
    if (Z1 === 0n) return p2;
    if (Z2 === 0n) return p1;
    const Z1Z1 = (Z1 * Z1) % P;
    const Z2Z2 = (Z2 * Z2) % P;
    const U1 = (X1 * Z2Z2) % P;
    const U2 = (X2 * Z1Z1) % P;
    const S1 = (((Y1 * Z2) % P) * Z2Z2) % P;
    const S2 = (((Y2 * Z1) % P) * Z1Z1) % P;
    const H = mod(U2 - U1);
    const R = mod(S2 - S1);
    if (H === 0n) return R === 0n ? dbl(p1) : INF;
    const HH = (H * H) % P;
    const HHH = (H * HH) % P;
    const V = (U1 * HH) % P;
    const X3 = mod(R * R - HHH - 2n * V);
    const Y3 = mod(R * (V - X3) - S1 * HHH);
    return [X3, Y3, (((Z1 * Z2) % P) * H) % P];
}

function mul(pt, k) {
    let r = INF;
    let a = pt;
    while (k > 0n) {
        if (k & 1n) r = add(r, a);
        a = dbl(a);
        k >>= 1n;
    }
    return r;
}

function affine([X, Y, Z]) {
    if (Z === 0n) return null;
    const zi = powmod(Z, P - 2n);
    const zi2 = (zi * zi) % P;
    return [(X * zi2) % P, (((Y * zi2) % P) * zi) % P];
}

const HEX = (len) => new RegExp(`^[0-9a-f]{${len}}$`);
const HEX64 = HEX(64);
const HEX128 = HEX(128);

function taggedHash(tag, ...parts) {
    const t = crypto.createHash("sha256").update(tag, "utf8").digest();
    const h = crypto.createHash("sha256").update(t).update(t);
    for (const p of parts) h.update(p);
    return h.digest();
}

/**
 * BIP340 verify. All inputs are lowercase hex: msg (32 bytes), x-only public key (32 bytes), signature (64 bytes).
 * Returns true or false, never throws.
 */
export function verifySchnorr(msgHex, pubkeyHex, sigHex) {
    try {
        const msg = String(msgHex || "").toLowerCase();
        const pub = String(pubkeyHex || "").toLowerCase();
        const sig = String(sigHex || "").toLowerCase();
        if (!HEX64.test(msg) || !HEX64.test(pub) || !HEX128.test(sig)) return false;

        // lift_x: the point with this x and an even y
        const px = BigInt("0x" + pub);
        if (px >= P) return false;
        const c = mod(px * px * px + 7n);
        let py = powmod(c, (P + 1n) / 4n);
        if ((py * py) % P !== c) return false;
        if (py & 1n) py = P - py;

        const r = BigInt("0x" + sig.slice(0, 64));
        const s = BigInt("0x" + sig.slice(64));
        if (r >= P || s >= N) return false;

        const e = BigInt("0x" + taggedHash("BIP0340/challenge", Buffer.from(sig.slice(0, 64), "hex"), Buffer.from(pub, "hex"), Buffer.from(msg, "hex")).toString("hex")) % N;
        // R = s*G - e*P
        const R = affine(add(mul(G, s), mul([px, P - py, 1n], e)));
        if (!R || R[1] & 1n) return false;
        return R[0] === r;
    } catch {
        return false;
    }
}
