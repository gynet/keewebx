# KeeWebX web interface

The Preact interface lives in `src/`. Vault models, storage and synchronization
live in `../vault`, and the KDBX implementation lives in `../db`. Shared visual
components and icons live in `../ui-kit`.

Run `bun run build` at the repository root to build the app at `dist/index.html`.
The root build runs
`bun run check:boundaries` to enforce package dependency directions.
