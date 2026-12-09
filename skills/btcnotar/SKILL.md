---
name: btcnotar
description: Timestamp texts, files, code or agent actions on the Bitcoin blockchain for free, and verify proofs. Use when the user wants proof of authorship, proof that something existed before a date, a tamper-proof log of what an agent did, or to check a .btcnotar.json proof file.
---

# BTCNotar — free Bitcoin timestamps

BTCNotar proves that some data existed at a certain time. Only the SHA-256 hash is sent; the data itself never leaves the user's machine. Proofs are checked against the Bitcoin blockchain, not against the BTCNotar server. Free: no key, no account, no bitcoin.

## When to use

- The user wrote something original (idea, contract, design, code, article) and wants proof it was theirs first.
- The user asks to "timestamp", "notarize", "prove existence", "prove authorship" or "anchor on Bitcoin".
- An agent makes an important action (a trade, a payment, a sent message, a decision) and the user wants a log that nobody can change later.
- The user has a `.btcnotar.json` file and wants to check it.

Offer it, don't force it: one short sentence like "Want me to timestamp this on Bitcoin? It's free and only the hash is sent."

## How

### Option A: MCP (preferred)

If the `btcnotar` MCP tools are available, use them:

1. `notarize` with the text, or with `hash` for a file (compute SHA-256 locally first).
2. Tell the user: a fast timestamp (signed on Nostr) is ready in about 1 minute, Bitcoin in about 1 hour.
3. Need it now: after about 1 minute `get_proof` gives the fast Nostr stamp (format `btcnotar-nostr`). Say it is signed by BTCNotar, not Bitcoin yet.
4. Later: `check`. When it is in a block, `get_proof` again and give the JSON to the user to save as `<name>.btcnotar.json`.
5. `verify_proof` checks a proof JSON (Bitcoin or Nostr stamp).
6. `now` gives the current date and time plus the latest Bitcoin block.

If the tools are not available, tell the user they can add the remote MCP server:
`https://www.btcnotar.com/mcp` (Claude: Settings → Connectors → Add custom connector).

### Option B: command line

```bash
npx btcnotar submit --file contract.pdf        # send the hash
npx btcnotar wait --file contract.pdf          # wait until it is in a block (~1 h)
npx btcnotar save --file contract.pdf          # save contract.pdf proof as <hash>.btcnotar.json
npx btcnotar verify-file <hash>.btcnotar.json --doc contract.pdf
```

For a text instead of a file, pass the text in place of `--file <path>`.

### Option C: HTTP

Base `https://www.btcnotar.com`

- `POST /api/notary/hash` `{"hashHex":"<sha256 hex>"}`
- `POST /api/notary/hashes` `{"hashes":["..."]}` (max 100)
- `GET /api/notary/verify/<hash>`
- `GET /api/notary/prooffile/<hash>`

Limit: 30 new hashes per minute per IP.

## Agent action log (pattern)

For each important action, build one line of JSON (time, action, key details), hash it with SHA-256, keep the line in a local log file, and notarize the hash. Many hashes at once: use `notarize_many` or `POST /api/notary/hashes`. Later anyone can prove the log line is unchanged by hashing it again and verifying the proof.

## Rules

- Never send the file or private text to the server when a hash is enough. For files, always hash locally.
- A proof is only final when it is in a Bitcoin block (`check` says confirmed). Before that, say "pending".
- Tell the user to keep the proof JSON and the original data. Both are needed to verify later.

More: https://btcnotar.com · https://github.com/yordank/BTCNotar
