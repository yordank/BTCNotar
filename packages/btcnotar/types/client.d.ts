// Types for the light entry "btcnotar/client" (also re-exported by "btcnotar").

export type Network = "mainnet" | "testnet" | "testnet4" | "signet";

export interface ProofStep {
    position: "left" | "right";
    hash: string;
}

/** A transaction as returned by a provider's fetchTransaction(). */
export interface ChainTx {
    txid: string;
    confirmed: boolean;
    blockHeight: number | null;
    blockHash: string | null;
    blockTime: number | null;
    vout: { scriptpubkey: string; value: number }[];
}

export interface Utxo {
    txid: string;
    vout: number;
    value: number;
    status?: { confirmed?: boolean };
}

/** Anything that can read the chain (and, for a notary, send transactions). */
export interface ChainProvider {
    fetchTransaction(txid: string): Promise<ChainTx | null>;
    fetchUtxos?(address: string): Promise<Utxo[]>;
    fetchFeeRateSatVb?(): Promise<number>;
    broadcastTx?(rawHex: string): Promise<string>;
    fetchTip?(): Promise<ChainTip>;
    /** Needed only for OpenTimestamps (.ots) export / verify. */
    fetchRawTransaction?(txid: string): Promise<string>;
    fetchMerkleProof?(txid: string): Promise<TxMerkleProof | null>;
    fetchBlockAtHeight?(height: number): Promise<BlockHeader | null>;
}

/** Position of a transaction in its block (mempool.space /tx/:txid/merkle-proof). */
export interface TxMerkleProof {
    block_height: number;
    merkle: string[];
    pos: number;
}

/** Block header data. merkleRoot in display (hex) order, time = unix seconds. */
export interface BlockHeader {
    height: number;
    hash: string;
    time: number;
    merkleRoot: string;
}

/** Latest block, from a provider's fetchTip(). time = unix seconds. */
export interface ChainTip {
    height: number;
    hash: string;
    time: number;
}

/** Result of client.now(). */
export interface NowResult {
    utc: string;
    date: string;
    unix: number;
    bitcoin: { network: Network; height: number; hash: string; blockTime: string; url: string } | null;
    bitcoinError?: string;
}

export declare class MempoolProvider implements ChainProvider {
    constructor(options?: { network?: Network; apiBase?: string; timeoutMs?: number });
    network: Network;
    apiBase: string;
    timeoutMs: number;
    fetchUtxos(address: string): Promise<Utxo[]>;
    fetchFeeRateSatVb(): Promise<number>;
    broadcastTx(rawHex: string): Promise<string>;
    fetchTransaction(txid: string): Promise<ChainTx | null>;
    fetchTip(): Promise<ChainTip>;
    fetchRawTransaction(txid: string): Promise<string>;
    fetchMerkleProof(txid: string): Promise<TxMerkleProof | null>;
    fetchBlockAtHeight(height: number): Promise<BlockHeader | null>;
}

/** Proof record from a server or notary. */
export interface ProofRecord {
    hash: string;
    merkleRoot: string;
    proof: ProofStep[];
    txid: string;
    batchId?: string;
    batchStatus?: "signed" | "broadcast" | "pending" | "confirmed";
    createdAt?: string;
    blockHeight?: number | null;
    blockHash?: string | null;
    blockTime?: number | null;
    status?: "anchored";
}

export interface PendingStatus {
    status: "pending";
    hash: string;
    addedAt?: string;
    nextSettleAt?: string | null;
    nostr?: NostrStatus;
}

export type VerifyFailReason =
    | "pending"
    | "unknown-hash"
    | "no-proof-found"
    | "merkle-proof-mismatch"
    | "transaction-not-found"
    | "on-chain-data-mismatch"
    | "document-hash-mismatch";

export interface VerifyOk {
    valid: true;
    confirmed: boolean;
    txid: string;
    merkleRoot: string;
    blockHeight: number | null;
    blockHash: string | null;
    blockTime: number | null;
    date: string | null;
    hash?: string;
}

export interface VerifyFail {
    valid: false;
    reason: VerifyFailReason;
    txid?: string;
    nextSettleAt?: string | null;
    hash?: string;
    documentHash?: string;
    /** While pending: the fast Nostr timestamp info from the server (newer servers). */
    nostr?: NostrStatus;
}

export type VerifyResult = VerifyOk | VerifyFail;

export interface ProofFile {
    format: "btcnotar-proof";
    version: 1;
    hash: string;
    merkleRoot: string;
    proof: ProofStep[];
    txid: string;
    network: Network;
    blockHeight: number | null;
    blockHash: string | null;
    blockTime: number | null;
    date: string | null;
    server: string | null;
    savedAt: string;
    /** The fast Nostr stamp of the same hash, if the server had one. */
    nostr?: NostrStamp;
}

// ---------------- Fast timestamp on Nostr

export interface NostrEvent {
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: string[][];
    content: string;
    sig: string;
}

/** Signed fast timestamp (about 1 minute), before the hash is in Bitcoin. Trust: the server's Nostr key + relays. */
export interface NostrStamp {
    format: "btcnotar-nostr";
    version: 1;
    hash: string;
    merkleRoot: string;
    proof: ProofStep[];
    event: NostrEvent;
    relays: string[];
    date: string;
    server: string | null;
}

export interface NostrStampPending {
    status: "pending";
    expectedAt?: string | null;
}

/** Short Nostr info in submit/status answers of a server. */
export interface NostrStatus {
    status: "pending" | "stamped";
    expectedAt?: string | null;
    date?: string;
    eventId?: string;
    relays?: string[];
    url?: string;
}

export interface NostrVerifyResult {
    valid: boolean;
    level: "nostr";
    reason?: "bad-stamp" | "document-hash-mismatch" | "wrong-event-kind" | "bad-nostr-signature" | "root-not-in-event" | "merkle-proof-mismatch" | "unknown-signer";
    hash?: string;
    eventId?: string | null;
    pubkey?: string | null;
    time?: number | null;
    date?: string | null;
    relays?: string[];
    /** The event was made after this Bitcoin block. */
    afterBlock?: { height: number; hash: string } | null;
    documentHash?: string;
    error?: string;
}

export declare const NOSTR_STAMP_KIND: 1906;
export declare const NOSTR_STAMP_FORMAT: "btcnotar-nostr";
export declare const NOSTR_STAMP_VERSION: 1;
/** NIP-01 event id. */
export declare function nostrEventId(event: Omit<NostrEvent, "id" | "sig">): string;
/** Event id + BIP340 signature check. */
export declare function verifyNostrEvent(event: NostrEvent): boolean;
/** Unsigned kind-1906 event for one minute of hashes. */
export declare function nostrStampTemplate(options: {
    merkleRoot: string;
    count: number;
    prev?: string | null;
    block?: { height: number; hash: string } | null;
    server?: string | null;
}): { kind: 1906; content: string; tags: string[][] };
export declare function toNostrStamp(options: { hash: string; leaves: string[] | MerkleTree; event: NostrEvent; relays?: string[]; server?: string | null }): NostrStamp;
export declare function checkNostrStamp(obj: unknown): NostrStamp;
/** Verify a stamp offline. Give `pubkey` to also require BTCNotar's key. */
export declare function verifyNostrStamp(stamp: NostrStamp, options?: { hash?: string; pubkey?: string }): NostrVerifyResult;

export type SubmitResult = (ProofRecord | PendingStatus) & { pendingCount?: number; nostr?: NostrStatus };
export type SubmitManyItem = SubmitResult | { hash: string; error: string };

export interface WaitOptions {
    /** How often to ask the server (ms). Default 60000. */
    intervalMs?: number;
    /** Give up after (ms). Default 3 hours. */
    timeoutMs?: number;
    /** Also wait for a block. Default false. */
    confirmed?: boolean;
    onUpdate?: (u: { status: "pending"; nextSettleAt: string | null } | { status: "unconfirmed"; txid: string }) => void;
}

export declare const DEFAULT_SERVER_URL: string;

/** SHA-256 of a string (UTF-8) or Buffer, as hex. */
export declare function sha256Hex(data: string | Buffer | Uint8Array): string;
/** SHA-256 of a file, read as a stream. */
export declare function sha256File(filePath: string): Promise<string>;

export declare class BTCNotarClient {
    constructor(options?: { serverUrl?: string; network?: Network; provider?: ChainProvider; timeoutMs?: number });
    serverUrl: string;
    network: Network;
    provider: ChainProvider;
    submit(hash: string): Promise<SubmitResult>;
    submitMany(hashes: string[]): Promise<SubmitManyItem[]>;
    getProof(hash: string): Promise<ProofRecord | PendingStatus | null>;
    verify(hash: string): Promise<VerifyResult>;
    waitForProof(hash: string, options?: WaitOptions): Promise<ProofRecord>;
    downloadProof(hash: string): Promise<ProofFile>;
    saveProof(hash: string, filePath: string): Promise<ProofFile>;
    /** The fast Nostr stamp (about 1 minute after submit), pending, or null. */
    getNostrStamp(hash: string): Promise<NostrStamp | NostrStampPending | null>;
    /** Current time + latest Bitcoin block (from the chain provider). */
    now(): Promise<NowResult>;
}

export declare function verifyProof(
    hash: string,
    record: Pick<ProofRecord, "merkleRoot" | "proof" | "txid"> | null | undefined,
    provider: ChainProvider
): Promise<VerifyResult>;

export declare const PROOF_FORMAT: "btcnotar-proof";
export declare const PROOF_VERSION: 1;
export declare function toProofFile(record: ProofRecord, options?: { network?: Network; server?: string | null }): ProofFile;
export declare function checkProofFile(obj: unknown): ProofFile;
export declare function readProofFile(filePath: string): ProofFile;
export declare function writeProofFile(filePath: string, proofFile: ProofFile | NostrStamp): string;
/** Bitcoin proof file: VerifyResult (+ `nostr` if it carries a stamp). Nostr stamp file: NostrVerifyResult. */
export declare function verifyProofFile(
    proofFileOrPath: string | ProofFile | NostrStamp,
    options?: { file?: string | Buffer; hash?: string; provider?: ChainProvider; nostrPubkey?: string }
): Promise<(VerifyResult & { nostr?: NostrVerifyResult }) | NostrVerifyResult>;

export declare class MerkleTree {
    constructor(hashesHex: string[]);
    leaves: string[];
    readonly root: string;
    getProof(index: number): ProofStep[];
    getProofForHash(hashHex: string): ProofStep[];
    static verifyProof(hashHex: string, proof: ProofStep[], rootHex: string): boolean;
}

export declare const MAGIC: Buffer;
export declare const OP_RETURN_MAX_BYTES: number;
export declare function encodeOpReturnPayload(merkleRootHex: string): Buffer;
export declare function decodeOpReturnPayload(payload: Buffer): string | null;
export declare function extractOpReturnData(tx: Pick<ChainTx, "vout">): string | null;
export declare function httpRequest(
    url: string,
    options?: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number }
): Promise<any>;

// ---------------- OpenTimestamps (.ots)

export interface OtsVerifyResult {
    valid: boolean;
    reason?: "bad-ots-file" | "unsupported-hash" | "document-hash-mismatch" | "on-chain-data-mismatch" | "pending" | "no-bitcoin-attestation";
    confirmed?: boolean;
    hash?: string;
    blockHeight?: number;
    blockHash?: string;
    blockTime?: number;
    date?: string | null;
    /** Calendars that still have a pending (not finished) proof. */
    pending?: string[];
    failedHeights?: number[];
    documentHash?: string;
    error?: string;
}

export interface OtsInfo {
    hash: string;
    bitcoin: number[];
    pending: string[];
    other: string[];
}

export declare const DEFAULT_OTS_CALENDARS: string[];
export declare const OTS_CALENDAR_WHITELIST: string[];
/** BTCNotar proof -> standard .ots file (tx must be in a block). */
export declare function proofToOts(record: ProofRecord | ProofFile, options: { provider: ChainProvider }): Promise<Buffer>;
/** Verify any .ots file against the blockchain. */
export declare function verifyOts(ots: Buffer | Uint8Array, options: { hash?: string; provider: ChainProvider }): Promise<OtsVerifyResult>;
/** Send a hash to the OpenTimestamps calendars. Returns a pending .ots. */
export declare function stampOts(
    hash: string,
    options?: { calendars?: string[]; timeoutMs?: number; minCalendars?: number }
): Promise<{ ots: Buffer; calendars: string[]; errors: { calendar: string; error: string }[] }>;
/** Get the finished Bitcoin proof for a pending .ots from the calendars. */
export declare function upgradeOts(
    ots: Buffer | Uint8Array,
    options?: { timeoutMs?: number; whitelist?: string[] }
): Promise<{ ots: Buffer; changed: boolean; complete: boolean; pending: string[] }>;
export declare function parseOts(ots: Buffer | Uint8Array): { hashOp: string; hash: string; timestamp: unknown };
export declare function serializeOts(ots: { hash: string; timestamp: unknown }): Buffer;
export declare function otsInfo(ots: Buffer | Uint8Array): OtsInfo;
