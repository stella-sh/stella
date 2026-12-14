# Views, HTML, Drive and cloud

Use the checkout's scripts (`V=.agents/skills/verify-stella`) with the same `STELLA_RUNE_RUN` as the copy. Never target the installed profile. Preserve evidence before `stop` removes the run.

## Render and interact

A new View is Rune TSX (`// @stella/rune 1` first line). HTML fallback and older kit TSX Views keep the same `.view.tsx` filename. For a new Rune file, inspect the private first picture and finish with the returned review id before checking the saved card. In the running copy create `$run/data/outputs/views/<conversation-id>/<slug>.view.tsx`, with optional `<slug>.data.json` containing actual JSON (not a quoted JSON string). Use the real conversation id for chat and library tests. On **Mac** the jailed copy has its own temporary directory:

```sh
run=$(s dir)
TMPDIR="$run/tmp" STELLA_DATA_DIR="$run/data" bun packages/views/scripts/check.ts "$file"
```

On other platforms use the copy's temp namespace and data directory. `ok: 1 view` alone can mean only static validation. Look for **on screen**, inspect the reported JPEG in `data/state/view-shots`, and exercise the relevant interaction. If the window surface can't be copied, use the opened viewer and `s shot` or another supported renderer. A rendered status or `elements` tree can prove content/layout, not appearance.

- For an owned library entry, also `call viewIndex.record` with `conversationId`, `filePath`, `slug`, `title`, `source`, `createdAt` in ms, and optional `kind` and `data` (see `packages/contracts/backend/view-index.ts`). Open via Files → Views or Apps. Check saved state across close/reopen. For a button that sends a request, verify the compact title/action, tap to expand and compare the full prompt with `history`, then collapse again.
- For a shared page serve the matching `/c/<Slug>/view.json` fixture, set `process.env.CANVAS_SHARE_BASE_URL` to the temporary server in `s eval`, then `await main.services.sharedViewTake.openLink("<Slug>")` in that copy. Prove the Run prompt, then the imported copy and its data, not merely the public URL. Use a synthetic account and verify separation from private Drive files.
- **Drive HTML is not a local View.** Upload an actual `.html` fixture with a visible marker and an interactive change via `drive.prepareUpload` (path, byte count, `text/html`) → PUT the bytes with the returned content type → `drive.finalizeUpload` (returned path and upload ID, type, source `upload`). Verify `drive.list`. Open it through Files → Drive or the `stella://drive/…` chat link, ideally in a second clean copy of the same account with no local fixture. Check first paint, interaction and reopen. This exercises the registered document, not a nonexistent local file. Compare a local HTML file only as a control. `bun "$V/scripts/upload-drive-fixtures.ts"` accepts a dev token then local/Drive path pairs, sets HTML MIME explicitly and lists the uploaded files. Keep the token out of logs.
- Test the default renderer first. `STELLA_NATIVE_HTML=0 s restart` selects the WebView comparison. Native HTML confines network and file access; a missing localhost beacon is not a render failure. For Three.js on Mac prove actual drawn WebGL 2 frames and input, not just a successful context or the fallback. For audio use an owned Drive track and check progress and continuity on opening the viewer.

## Dev accounts and cloud

Use a private Worker Preview for backend work (`bun run preview -- up` and matching `down`, see `DEPLOY.md`); set `STELLA_BACKEND_URL` consistently. Shared dev is for paths the preview cannot exercise, such as account-key gateway checks. See `areas/stella-verify-cloud.md` and `areas/stella-verify-devices.md`. Use a fresh test owner to avoid stale owner state. Keep all tokens and private environments out of evidence.

```sh
bun "$V/scripts/backend-call.mjs" call conversations.bootstrap '{}'
bun "$V/scripts/backend-call.mjs" history "$conversation"
node "$V/cloud-turn.mjs" --email "$email" --conversation "$conversation" --prompt 'Reply with a short greeting.'
```

`backend-call` also supports `view` and `history-query`. It reads the named run's dev identity, or set `STELLA_VERIFY_ACCOUNT_EMAIL` explicitly; use `STELLA_VERIFY_PLAN=keep` to avoid changing its plan. A follow-up needs both the same email and conversation. Cloud-turn defaults to Pro; match the intended plan. `--wait-report` waits beyond the initial answer for a delegated task's report. Check canonical history and both clients for a sync proof. A cloud turn is not proof of phone input, extension pairing or a local device action.