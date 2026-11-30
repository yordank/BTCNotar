// x402: AI agents pay a few cents in USDC (Base) per request, with no account and no key.
// The paid route is listed in the x402 Bazaar, where autonomous agents look for services.
//
//   POST /x402/notarize   body { "hashes": ["<sha256 hex>", ...] }  (1-100 hashes, $0.01 per request)
//
// It does the same as the free queue, but without the per-IP rate limit.
//
// Turned on only when these env vars are set:
//   X402_PAY_TO          your EVM address on Base that receives the USDC
//   CDP_API_KEY_ID       Coinbase Developer Platform API key (for the CDP facilitator)
//   CDP_API_KEY_SECRET
// Optional:
//   X402_PRICE           default "$0.01"
//   X402_ENVIRONMENT     "production" (Base mainnet, default) or "development" (Base Sepolia)

export const X402_PATH = "/x402/notarize";

const DESCRIPTION =
    "Timestamp SHA-256 hashes on the Bitcoin blockchain. Send 1-100 hashes; they are written to Bitcoin " +
    "in the next batch (about every hour, one OP_RETURN with a Merkle root). Returns the status of each hash " +
    "and links to verify it and download the proof file. Only hashes are sent, never the data.";

const OUTPUT_EXAMPLE = {
    results: [{ hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", status: "pending", nextSettleAt: "2026-11-30T12:00:00.000Z" }],
    pendingCount: 1,
    links: {
        verify: "https://www.btcnotar.com/api/notary/verify/<hash>",
        proofFile: "https://www.btcnotar.com/api/notary/prooffile/<hash>",
    },
};

const HASH_SCHEMA = { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "SHA-256 hash, 64 hex characters" };

/**
 * Mount the paid x402 route. Returns null (and does nothing) when x402 is not configured
 * or cannot start, so the rest of the site keeps working.
 * @param {import("express").Express} app
 * @param {{ handler: (req, res) => any, log?: (msg: string) => void }} opts
 */
export async function mountX402(app, { handler, log = console.log, env = process.env }) {
    const payTo = env.X402_PAY_TO;
    if (!payTo || !env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) {
        log("x402: off (set X402_PAY_TO, CDP_API_KEY_ID, CDP_API_KEY_SECRET to turn it on)");
        return null;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
        log("x402: off (X402_PAY_TO must be an EVM address 0x...)");
        return null;
    }
    const environment = env.X402_ENVIRONMENT === "development" ? "development" : "production";
    const network = environment === "development" ? "eip155:84532" : "eip155:8453"; // Base Sepolia / Base
    const price = env.X402_PRICE || "$0.01";

    try {
        const { createX402Server } = await import("@coinbase/cdp-sdk/x402");
        const { paymentMiddlewareFromHTTPServer } = await import("@x402/express");
        const { declareDiscoveryExtension } = await import("@x402/extensions/bazaar");

        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout after 20 s")), 20_000).unref?.());
        const server = await Promise.race([timeout, createX402Server({
            apiKeyId: env.CDP_API_KEY_ID,
            apiKeySecret: env.CDP_API_KEY_SECRET,
            environment,
            payToConfig: { type: "address", evm: payTo },
            routes: {
                [`POST ${X402_PATH}`]: {
                    price,
                    description: DESCRIPTION,
                    networks: [network],
                    extensions: {
                        ...declareDiscoveryExtension({
                            bodyType: "json",
                            input: { hashes: [OUTPUT_EXAMPLE.results[0].hash] },
                            inputSchema: {
                                type: "object",
                                required: ["hashes"],
                                properties: { hashes: { type: "array", minItems: 1, maxItems: 100, items: HASH_SCHEMA } },
                            },
                            output: { example: OUTPUT_EXAMPLE },
                        }),
                    },
                },
            },
        })]);

        app.use(paymentMiddlewareFromHTTPServer(server));
        app.post(X402_PATH, handler);
        log(`x402: on — POST ${X402_PATH} for ${price} on ${network}, paid to ${payTo}`);
        return server;
    } catch (e) {
        log(`x402: could not start (${e?.message || e}) — the site keeps working without it`);
        return null;
    }
}
