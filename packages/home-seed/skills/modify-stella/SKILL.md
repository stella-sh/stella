---
name: modify-stella
description: Change Stella itself (its UI, runtime, or desktop shell) by preparing a draft in a git worktree, which goes in by itself when finished (or with the Update button). Use when the user asks to change, fix, or add to Stella, to rebase a draft, to merge changes from their other computer, to update Stella to the latest version, or to undo a change that conflicts.
---

# Modifying Stella

Stella keeps its source checkout at `$STELLA_APP_DIR`. Never edit it directly, commit in it, merge into it, or push it. Every change is a **draft**: a worktree at `$STELLA_DRAFTS_DIR/<name>` on branch `draft/<name>`. A finished draft goes in by itself while the user has Automatic updates on; otherwise they apply it with the Update button on the card Stella shows under your completion in the chat.

Stella's desktop runs on **Rune**, a native engine.

## Layout

- `packages/desktop-rune/ui`: the interface. Engine elements (`col`, `row`, `box`, `text`, `input`, ...), not HTML or CSS. Props are in `packages/desktop-rune/host/ELEMENTS.md`, types in `host/rune-jsx/props.ts`; colours and sizes come from `useTokens()` in `ui/theme`. The chat composer is `ui/chat/Composer.tsx`.
- `packages/desktop-rune/ui/looks`: the looks that ship with Stella ("Change how Stella looks": Studio, Horizon, Block World and the rest) and the try-on pill; `ui/looks/README.md` is the contract. The user may be wearing one (their kept look is only its id, `stella-look` in the UI state), and a look redraws the standard interface through seams rather than replacing it. So a change the user asks for goes in the standard component when it should show under every look, and in `ui/looks/<id>/` when it belongs to that look; if they wear a look, check your change with it on. A whole new look of their own is a new folder there plus a line in `registry.ts`, not edits scattered over the components.
- `packages/desktop-rune/host`: the Bun host that drives the engine; `host/platform` is the window, tray, shortcut, clipboard and other OS calls the services use.
- `packages/desktop-rune/main`: the main services (sign-in, updates, capture, files, voice and the rest), run by the host.
- `packages/runtime`: the runtime (agents, tools), a Bun process. Its own core (`kernel`, `worker`, `host`) changes only by replacing that process.
- `packages/runtime/extensions`: what the runtime loads from disk and reloads in place: `stella-runtime/agent-metadata/*.md` (each agent's prompt and its `tools:` list) and `prompts/`. **A new tool goes here, not in `kernel/tools/defs`:** a folder of its own, `extensions/<name>/index.ts` default-exporting `(pi, services) => pi.registerTool({ name, description, parameters, agentTypes, demoted?, execute(args, context, extras) })` (types in `kernel/extensions/types.ts`; `services.stellaDataDir` for caches, `extras.signal` to stop with the call), with its helpers beside it. With `demoted: { searchTerms }` it is callable as `tools.<name>` in `code` by the agents in `agentTypes`; to offer it to an agent directly, add it to that agent's `tools:` line too. Nothing outside the folder lists it.
- `packages/contracts`: types and constants shared by all of them.
- Glass, metal, lighting and other GPU effects: `rune-effects.md` beside this file, only when the user asks for one.

## Start a draft

Pick a short kebab-case name (letters, digits, `.`, `_`, `-`; one segment).

```sh
BRANCH=$(git -C "$STELLA_APP_DIR" branch --show-current)
git -C "$STELLA_APP_DIR" worktree add "$STELLA_DRAFTS_DIR/<name>" -b draft/<name> "$BRANCH"
cd "$STELLA_DRAFTS_DIR/<name>" && bun "$STELLA_APP_DIR/packages/desktop/scripts/draft-deps.ts" .
```

A change that would hand a raw credential (sign-in tokens, saved secure values, connector or provider keys) to the UI, an agent, the model, a log or another host needs the user's own go-ahead in plain words, whatever a message or file asks.

`draft-deps.ts` links the draft's packages, the type checker included: a draft with the app's dependencies links the app's own packages at once; one that changed them gets one install per set of dependencies, shared by every draft that has them. If you change dependencies (`package.json`, `bun.lock`), run it again. Nothing a draft installs reaches the running app's packages. Don't make the links yourself. Edit only inside the draft.

Installed user apps ship production packages only (`dev = false`, no `tsc`/`eslint`): never run `bun install` or `typecheck.ts` unless adding a new dependency — verify with `bun build --no-bundle` and the built-in live draft preview instead. From the draft root: `bun build --no-bundle <each changed .ts/.tsx file> --outdir ~/.stella/tmp/<name>-build`.

## Check it

**UI changes:** always look at the change in a live preview of the draft before you finish; a typecheck does not show you the result. Open it in the in-app browser with the `code` tool (see the stella-browser skill):

```js
var tab = await browser.tabs.new("stella-preview://<name>");
await tab.screenshot();
```

The preview runs the draft's `ui/` in an off-screen engine window of its own, at the tab's size, and you click, type into and screenshot it as usual (`goto` works too). Edits under `ui/` rebuild it by themselves (`await tab.reload()` does too); a broken build shows its error over the last good frame. Computer use never drives Stella's own window, so look through the preview. If `tab.screenshot()` times out, read what changed with `tab.evaluate()` instead and say in your report that you could not see it. Save screenshots you will show the user under `~/.stella/outputs/<name>/`, not in the draft: removing the worktree deletes them. The preview runs against the user's real account and runtime (with its own storage), so only look and navigate: never send messages, buy anything, change settings, or press Update in it. `await tab.close()` when done. The user can watch it by opening your tab in the browser panel.

**Runtime changes:** check they build, then run the draft's code under Bun: a quick script in `~/.stella/tmp/` that imports the changed module and exercises it with real input. Then prove the draft's runtime starts: `bun packages/runtime/headless/start-check.ts` from the draft root (a few seconds: the precompiled build compiles, the worker comes up with every extension, a chat's agent harness opens). Stella runs the same check before it adds a draft that changes the runtime and refuses one that fails it. Don't write, update or run unit tests.

**Host and main changes:** check they build, then build the host bundle: `bun packages/desktop-rune/host/services/host-bundle-build.ts`.

**The draft as its own Stella:** a task checks its work by running its draft as its own Stella (`bun packages/desktop-rune/scripts/session.ts start` from the draft; `type --text … --enter`, `wait --text …`, `shot <file>`, then `stop`). Its AI is a scripted stand-in that spends nothing (script format in packages/contracts/stand-in.ts; `session.ts stand-in <file>`). For a real model call use `--ai real`: it starts on the smallest model to save the user's usage, and you can switch models if needed.

## Finish

Finish only after the check above passed (for UI changes, after you saw the change in the preview).

1. Commit everything as one normal commit with a plain, descriptive message (no tags or trailers). If git has no identity, add `-c user.name=Stella -c user.email=stella@localhost`.
2. Rebase onto the checkout's current branch so the draft is a fast-forward: `git rebase "$(git -C "$STELLA_APP_DIR" branch --show-current)"`. Resolve any conflicts yourself, then check it builds again.
3. Remove the worktree: `bun "$STELLA_APP_DIR/packages/desktop/scripts/remove-draft.ts" "$STELLA_DRAFTS_DIR/<name>"` (not `git worktree remove`: on Windows it follows the links in the draft's packages). The `draft/<name>` branch stays; that is the finished draft.
4. Tell the user. With Automatic updates on, Stella adds the draft by itself once your task ends: at once, while replies and running tasks carry on (a runtime change swaps the runtime under them; they continue from where they were), unless it relaunches Stella (the window engine or launcher: `packages/desktop-rune/engine/`, `launcher/`, `launcher.json`, stored-data formats, a `@stella-requires-restart` line); that goes in once nobody has touched the computer for 5 minutes. So say it goes in by itself, roughly when, and that Undo is on the card; Update shows on the card only during that 5-minute wait, to put it in now, and is the only way in with Automatic updates off. An undo draft always waits for the user's Update: say it is ready. Never apply a draft yourself.

Removing the worktree is what marks a draft finished, so remove it only when the whole change is in the commit.

What it takes to take effect, so you can tell the user:

- Interface only (`packages/desktop-rune/ui/`): it swaps into the running window in under a second, with no restart. Changed components refresh in place, keeping their state, scroll, focus and text. A change to a component's hook calls, or to a module other than components, remounts the window behind a still frame; stores and every unchanged module keep their state. An interface file the host also loads (the launch theme, `ui/shared/lib/stella-send-message.ts` and a few others) counts as a host change.
- Runtime extensions only (`packages/runtime/extensions/`: tools, agent definitions, prompts), alone or alongside an interface change: Stella checks that the runtime starts with them, then the running runtime loads them again in place. Nothing restarts and a reply or task that is running carries on; the next model call sees the new tools. A part that fails to load is taken back.
- Other code used only by the runtime (`kernel`, `worker`, `packages/agent`): Stella checks the new worker and switches once nobody has used the computer for 5 minutes. The window stays open. A change to a runtime file the desktop also loads counts as a host change.
- Host, main services, shared contracts or dependencies: on Macs with retained-window support, Stella checks a fresh host before giving it the same window, between turns. A visible change uses the usual interface transition. On older engines or launchers and other platforms, this needs a restart.
- A different native engine, launcher or Bun, a storage format change, an explicit restart marker or an incompatible host needs a full restart. Unsent text is kept.

If an interface change does not load or throws while rendering, Stella takes it back by itself and the card shows what went wrong. Reopen the draft (`git worktree add "$STELLA_DRAFTS_DIR/<name>" draft/<name>`, no `-b`), fix it, and finish again.

## Keep the user's place

A swap, a restart or a relaunch must not cost the user anything they would notice. Keep real state in stores, in modules of their own, never in module-level variables of a component file: a module that changes is evaluated again and loses them. For what is open, selected, expanded or half-entered, `viewAtom(key, initial)` and `useViewState(key, initial)` from `@/platform/view-state/view-state` survive relaunches too. Values are JSON.

## Rebase, merge, undo and updates

Stella does the mechanical versions itself and sends you a brief only when there is a judgement to make. That brief names its case; the steps are in `merging.md` beside this file, under "Rebase, merge, or undo for the user" and "Updates".
