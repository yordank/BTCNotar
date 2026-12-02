export { BTCNotar, selectUtxo } from "./src/notary.js";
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
export { MemoryStore, FileStore } from "./src/store.js";
export {
    MempoolProvider,
    createOpReturnTx,
    buildOpReturnScript,
    encodeOpReturnPayload,
    decodeOpReturnPayload,
    extractOpReturnData,
    MAGIC,
    OP_RETURN_MAX_BYTES,
    RBF_SEQUENCE,
    httpRequest,
} from "./src/bitcoin.js";
