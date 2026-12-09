# btcnotar-mcp

**MCP server for [btcnotar](https://www.npmjs.com/package/btcnotar): let AI agents prove that a text or a file existed at a certain time — on the Bitcoin blockchain.**

- **Free.** No key, no bitcoin, no account. The public server pays the fee.
- **Private.** Only the SHA-256 hash is sent. Files never leave your computer.
- **Trustless.** Proofs are checked against the Bitcoin blockchain itself.

Works with Claude, ChatGPT, Cursor, VS Code and any other MCP client — as a remote URL or on your computer.

## Option 1: remote — nothing to install

Add this URL as a custom connector:

```
https://www.btcnotar.com/mcp
```

- **Claude** (web, desktop, phone): Settings → Connectors → Add custom connector → paste the URL.
- **Claude Code:** `claude mcp add --transport http btcnotar https://www.btcnotar.com/mcp`
- **Cursor / VS Code / others:** add a server with type `http` and this URL.

The remote server works with **texts and hashes** (it cannot read files on your computer).
For a file, the agent sends its SHA-256 hash. Tools: `notarize`, `notarize_many`, `check`,
`get_proof` (returns the proof file JSON), `verify_proof`, `hash`, `now`.

## Option 2: local — can notarize your files

### Claude Desktop

Settings → Developer → Edit Config, then add:

```json
{
  "mcpServers": {
    "btcnotar": {
      "command": "npx",
      "args": ["-y", "btcnotar-mcp"]
    }
  }
}
```

Restart Claude Desktop.

### Claude Code

```bash
claude mcp add btcnotar -- npx -y btcnotar-mcp
```

### Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "btcnotar": { "command": "npx", "args": ["-y", "btcnotar-mcp"] }
  }
}
```

### VS Code

`.vscode/mcp.json`:

```json
{
  "servers": {
    "btcnotar": { "type": "stdio", "command": "npx", "args": ["-y", "btcnotar-mcp"] }
  }
}
```

Needs Node.js 18 or newer.

## What you can ask

> Notarize `C:\docs\contract.pdf` on Bitcoin.

> Is `contract.pdf` on the blockchain yet? If yes, save the proof next to it.

> Notarize all files in this folder.

> Check `contract.pdf.btcnotar.json` against `contract.pdf`.

## Tools (local)

| Tool | What it does |
|---|---|
| `notarize` | Send a text, file or hash. Returns `pending` and the time it goes on Bitcoin (about 1 hour). |
| `notarize_many` | Many texts, files or hashes in one call (one Bitcoin transaction). |
| `check` | Is it on the blockchain? Verifies the proof on the chain. Returns block and date. |
| `save_proof` | Save the proof file `<file>.btcnotar.json`. Keep it with the document. Before Bitcoin it saves the fast Nostr stamp. |
| `verify_proof_file` | Verify a saved proof file (and optionally the document). No btcnotar server needed. |
| `hash` | SHA-256 of a text or file. Nothing is sent. |
| `now` | Current date and time (UTC) plus the latest Bitcoin block. A time reference that cannot be faked. |

Flow: `notarize` → about 1 minute: `save_proof` gives a fast timestamp (signed Merkle root on Nostr) → about 1 hour: `check` → `save_proof` again for the Bitcoin proof.

The fast timestamp trusts BTCNotar's Nostr key and the relays. The Bitcoin proof needs no trust.

## Settings (optional)

| Variable | Default |
|---|---|
| `BTCNOTAR_SERVER` | free public server |
| `BTCNOTAR_NETWORK` | `mainnet` |
| `BTCNOTAR_MEMPOOL_API` | `https://mempool.space/api` |

Add them in the `env` part of the config:

```json
{ "command": "npx", "args": ["-y", "btcnotar-mcp"], "env": { "BTCNOTAR_NETWORK": "testnet" } }
```

## Support ⚡

Free to use — the server pays the Bitcoin fees. Like it? Send sats to **`trappedknight861@walletofsatoshi.com`**.

## License

MIT
