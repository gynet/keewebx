# Workspace guide

| Module | Responsibility |
| --- | --- |
| `ui` | App screens, settings and the built-in extension UI |
| `vault` | Vault sessions, storage, permissions and the Connect server |
| `client-extension` | Installable browser extensions and the standalone Connect userscript |
| `extension-contract` | Version checks, theme schemas and manifest validation |
| `extension-sdk` | Theme extension authoring helpers and CLI |
| `db` | KeePass file format and cryptography |
| `ui-kit` | Shared components and design tokens |
| `diagnostics` | Shared diagnostic events and redaction |

## Local development

Use Bun and Node.js 22.15 or later for the webpack development server.
From the repository root, run `bun install --frozen-lockfile`, then `bun run dev`.

## Finding a built-in extension

Start in `ui/src/extensions/core/<name>` for the interface and
`vault/src/extensions/core` for vault-side behavior. Keep code that needs
an unlocked vault behind the vault module's public API.

For Connect, each side exposes `extensions/core/connect/index.ts`.
The App owns approval prompts and vault access. Browser integration lives in
`client-extension/src` and `client-extension/userscript/src`. Both clients
use the same encrypted protocol implementation.

Keep unit tests next to the owning source tree in `tests/`. Browser client
integration tests live in `e2e/client-extension/` at the repository root.
Run `bun run check:boundaries` from the root to verify imports.
