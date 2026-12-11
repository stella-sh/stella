# Stella (`stella-sh/stella`)

- **Package manager:** `bun` only (never `npm` or `pnpm`). Install worktree deps via `bun run deps <kind>` (`desktop`, `runtime`, `backend`, `mobile`, `website`, `full`); never symlink `node_modules`.
- **Verification:** Unit tests are banned (`bun run check:invariants` enforces this). Prove changes via `typecheck`, `lint`, `runtime:typecheck`, `check:invariants`, `check:boundary`, `check:ratchet`, `check:generated`, and real product runs (`packages/desktop-rune/scripts/session.ts`, `.agents/skills/verify-stella/cloud-turn.mjs`). Keep proof artifacts outside the worktree (`~/.stella/outputs/`).
- **Isolation & deploys:** Never touch the user's `~/.stella` or installed app dir. Test backend changes on a Preview (`workers/cloud-builder`: `bun run preview -- up --name <name>`); dev (`https://stella-v2-cloud-builder-dev.fromyou.workers.dev`) is shared. Never publish prod without explicit approval (`DEPLOY.md`).
- **Git & code:** Stage only your own files by explicit path; never discard or revert others' work. Keep heavy I/O off the UI host thread (60fps budget).
