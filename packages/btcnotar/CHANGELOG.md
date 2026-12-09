# Changelog

## 0.7.0

- New: fast timestamps on Nostr ("Nostr stamps"). A server publishes, about every minute, one signed
  Nostr event (kind 1906) with the Merkle root of the hashes it received. Each hash gets a stamp
  (format `btcnotar-nostr`) within about a minute; the Bitcoin proof follows as before (about an hour).
  A stamp trusts the server's Nostr key and the relays; the Bitcoin proof needs no trust.
  - `verifyNostrStamp(stamp, { hash, pubkey })` — offline check: event id, BIP340 signature, Merkle path
  - `client.getNostrStamp(hash)`; `client.verify()` passes the server's `nostr` info while pending
  - Proof files can carry the stamp as `nostr`; `verifyProofFile` and `writeProofFile` accept a stamp file too
  - `nostrStampTemplate`, `toNostrStamp`, `verifyNostrEvent`, `nostrEventId`, `NOSTR_STAMP_KIND`
  - BIP340 check in pure JavaScript: `btcnotar/client` still loads no secp256k1 package

## 0.6.0

- New: OpenTimestamps (.ots) support. The BTCNotar proof format and the notary do not change.
  - `proofToOts(proof, { provider })` — a BTCNotar proof as a standard `.ots` file (check it with `ots verify`)
  - `verifyOts(ots, { hash, provider })` — verify any `.ots` file against the blockchain
  - `stampOts(hash)` / `upgradeOts(ots)` — optional second anchor with the OpenTimestamps calendars
  - `otsInfo`, `parseOts`, `serializeOts`
- New: `MempoolProvider.fetchRawTransaction()`, `fetchMerkleProof()`, `fetchBlockAtHeight()`
- CLI: `ots`, `verify-ots`, `ots-info`, `ots-stamp`, `ots-upgrade`

## 0.5.0

- Default server is now `https://www.btcnotar.com` (the old Railway address still works)
- New: `client.now()` — current time + the latest Bitcoin block (height, hash, time)
- New: `MempoolProvider.fetchTip()`
- CLI: `btcnotar now`

## 0.4.0

- Safer `settle()`: the signed transaction and proofs are saved before sending; resent after a crash; hashes go back to the queue if the network rejects the tx
- Picks a UTXO that is big enough for the fee (not just the first one)
- Transactions signal Replace-By-Fee
- `FileStore` writes atomically (no broken JSON after a crash)
- `addHash` accepts only 64 hex chars, and does not queue a hash that is already anchored
- Fix: hashes with upper case letters were not found in the store
- New: `client.submitMany(hashes)`, `sha256File(path)`
- New light entry `btcnotar/client` (no bitcoinjs-lib)
- TypeScript types
- No more `axios` and `dotenv` dependencies (uses built-in `fetch`)
- CLI: `BTCNOTAR_MEMPOOL_API`

## 0.3.0

- Proof files: `waitForProof`, `saveProof`, `downloadProof`, `verifyProofFile`
- CLI: `wait`, `save`, `verify-file`, `--file`
