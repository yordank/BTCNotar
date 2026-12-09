// Light entry: everything to use a BTCNotar server and verify proofs.
// No bitcoinjs-lib / secp256k1 is loaded.
//   import { BTCNotarClient, verifyProofFile } from "btcnotar/client";
export { BTCNotarClient, sha256Hex, sha256File, DEFAULT_SERVER_URL } from "./src/client.js";
export { verifyProof } from "./src/verify.js";
export {
    verifyProofFile,
    toProofFile,
    readProofFile,
    writeProofFile,
    checkProofFile,
    PROOF_FORMAT,
    PROOF_VERSION,
} from "./src/prooffile.js";
export { MerkleTree } from "./src/merkle.js";
export {
    verifyNostrStamp,
    verifyNostrEvent,
    nostrEventId,
    nostrStampTemplate,
    toNostrStamp,
    checkNostrStamp,
    NOSTR_STAMP_KIND,
    NOSTR_STAMP_FORMAT,
    NOSTR_STAMP_VERSION,
} from "./src/nostr.js";
export {
    proofToOts,
    verifyOts,
    stampOts,
    upgradeOts,
    parseOts,
    serializeOts,
    otsInfo,
    DEFAULT_OTS_CALENDARS,
    OTS_CALENDAR_WHITELIST,
} from "./src/ots.js";
export {
    MempoolProvider,
    httpRequest,
    MAGIC,
    OP_RETURN_MAX_BYTES,
    encodeOpReturnPayload,
    decodeOpReturnPayload,
    extractOpReturnData,
} from "./src/chain.js";
