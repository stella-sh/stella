import type { UpdatePlan } from "./update-plan.js";

export type AgentBrief = { description: string; prompt: string };

export const mergeDraftName = (tip: string) => `update-${tip.slice(0, 12)}`;

export const remoteMergeDraftName = (tip: string) => `merge-${tip.slice(0, 12)}`;

const listing = (paths: string[], limit = 40) => {
  const shown = paths.slice(0, limit).map((path) => `- ${path}`);
  if (paths.length > limit) shown.push(`- …and ${paths.length - limit} more`);
  return shown.join("\n");
};

const reason = (
  plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
  gateOutput: string | undefined,
  what: string,
) =>
  plan.kind === "conflict"
    ? `Git cannot merge it on its own: ${plan.conflicts.length} file(s) conflict.

Conflicting files:
${listing(plan.conflicts)}`
    : `Git merges it without a single conflict, but the merged tree fails the check the app runs before it applies ${what} by itself: the host must build, Stella's runtime must start (its precompiled build compiles, its worker comes up with every extension, and a chat's agent harness opens; \`bun packages/runtime/headless/start-check.ts\` in the draft runs that part) and its interface must load and draw its first frame. Resolve what the merge got wrong, not just the symptom.

Check output:
\`\`\`
${gateOutput ?? "(not captured)"}
\`\`\``;

const state = (
  plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
  head: string,
  theirs: { label: string; ref: string; pinned?: true },
) => `State the app established, so you do not have to:

- ${theirs.label}: \`${plan.tip}\` — "${plan.subject}"
${
  theirs.pinned
    ? `- Commit to merge: \`${plan.tip}\`, exactly (already fetched; never fetch or pull yourself). It came from \`${theirs.ref}\`, which may have moved on since: merge this commit, not the ref.`
    : `- Ref to merge: \`${theirs.ref}\` (already fetched; never fetch or pull yourself)`
}
- This checkout's HEAD: \`${head}\`
- Commit the two sides last shared (the merge base): \`${plan.base}\`
- Commits that side has that this checkout lacks: ${plan.count}
- This checkout has changes of its own against that merge base: ${plan.localChanges ? "yes" : "no"}`;

const KEEP_MERGE = `Keep the merge commit — do not squash or rebase it.`;

export type OwnChange = { sha: string; subject: string; threadId?: string };

const ownChangesList = (changes: OwnChange[]) =>
  changes.length === 0
    ? ""
    : `

The user's own commits in this merge, newest first:
${changes
  .map((change) => `- \`${change.sha.slice(0, 12)}\` "${change.subject}"${change.threadId ? ` — made by task \`${change.threadId}\`` : ""}`)
  .join("\n")}`;

export const upstreamMergeBrief = (
  plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
  head: string,
  gateOutput?: string,
  changes: OwnChange[] = [],
): AgentBrief => ({
  description: `Merge Stella update ${plan.tip.slice(0, 7)}`,
  prompt: `An official Stella update has to be merged with this computer's own changes. The user already pressed Update, so nobody is waiting on a question — finish the draft. Stella applies it by itself as soon as you finish, at a moment that doesn't interrupt them; they are not asked again.

Follow the "Updates" section of the modify-stella skill. Name the draft \`${mergeDraftName(plan.tip)}\`.

${reason(plan, gateOutput, "an update")}

${state(plan, head, {
  label: "Published version (upstream)",
  ref: "refs/remotes/stella-upstream/main",
  pinned: true,
})}

Resolve every conflict by keeping the user's changes: take the new version's code, then carry the user's changes onto it so both work. ${KEEP_MERGE}

Keep what the user's changes were for, not just their lines. When the diff doesn't make that plain, find out why they wanted them before you resolve: \`history\` in \`code\` reads Stella's conversation with them (\`history.search("…", { thread: "stella" })\`, \`history.read(fromSeq, toSeq, { thread: "stella" })\`) and the thread of a task that made a change (\`{ thread: "<its thread id>" }\`); ~/.stella/memories/areas/stella-self-built.md and the memory files it points to may say too. Nobody is asked.${ownChangesList(changes)}

This merge is for this computer's checkout. The app already made sure no other task merges this same checkout and version; a merge task on another of the user's computers is for that computer's own checkout, so it never stands in for this one. Your finished merge goes by itself to their other computers that are at this same version.

Your report is what the user sees about this update in the chat: say in a sentence or two that the update is merged and goes in by itself now, and how their own change was kept. If the two genuinely can't both work, say plainly what had to give.`,
});

export const remoteMergeBrief = (
  plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
  head: string,
  forkRef: string,
  gateOutput?: string,
): AgentBrief => ({
  description: `Merge changes from another computer ${plan.tip.slice(0, 7)}`,
  prompt: `The user changed Stella on another of their computers, and that change has to be merged with this computer's own changes. One account is one Stella on every computer, so this merge is not a question for anyone — finish the draft. Stella applies it by itself as soon as you finish, at a moment that doesn't interrupt them, and the result then reaches every computer on the account.

Follow the "Rebase, merge, or undo for the user" section of the modify-stella skill, the "changes from another computer diverged" case. Name the draft \`${remoteMergeDraftName(plan.tip)}\`.

${reason(plan, gateOutput, "a change from another computer")}

${state(plan, head, {
  label: "The other computer's version (the fork)",
  ref: forkRef,
  pinned: true,
})}

Both sides are the user's own work, so neither wins by default: keep what each one was for. ${KEEP_MERGE}`,
});

export type StaleDraft = {
  name: string;
  plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>;
  gateOutput?: string;
};

const staleDraftFacts = ({ name, plan, gateOutput }: StaleDraft, head: string) => `${reason(plan, gateOutput, "a change")}

${state(plan, head, {
  label: `The draft's tip (draft/${name})`,
  ref: `refs/heads/draft/${name}`,
})}`;

const STALE_KEEP =
  "Keep what the change was for: take the current version's code, then carry the change onto it so it still does what it set out to do.";

const staleDraftSections = (drafts: StaleDraft[], head: string) =>
  drafts.map((draft, index) => `### ${index + 1}. \`draft/${draft.name}\`\n\n${staleDraftFacts(draft, head)}`).join("\n\n");

const STALE_STACK = `Do them one after another, in this order, each on its own branch, and stack them: rebase the first onto the checkout's current branch, and every next one onto the finished branch of the one before it (\`git rebase draft/<the one before>\`), so they fit together and Stella puts them in together. Check each as you go; once the last one is done, check it builds and starts with all of them in it.`;

/** Every draft waiting for this at once goes to one task: they meet the same version, and each other. */
export const staleDraftsBrief = (drafts: StaleDraft[], head: string): AgentBrief => {
  const [first] = drafts;
  if (drafts.length === 1 && first) {
    const { name } = first;
    return {
      description: `Bring the draft "${name}" up to date`,
      prompt: `A finished change of the user's was made against an older version of Stella and no longer fits the current one. They pressed Update on it, so they want it — bring it up to date and leave it finished on its own branch, \`draft/${name}\`. Stella applies it by itself as soon as you finish.

Follow the "Rebase, merge, or undo for the user" section of the modify-stella skill, the "stale draft" case: \`git worktree add "$STELLA_DRAFTS_DIR/${name}" draft/${name}\` (no \`-b\`), rebase onto the checkout's current branch, resolve, check, finish.

${staleDraftFacts(first, head)}

${STALE_KEEP}`,
    };
  }
  return {
    description: `Bring ${drafts.length} drafts up to date`,
    prompt: `${drafts.length} finished changes of the user's were made against older versions of Stella and no longer fit the current one. They pressed Update, so they want them — bring all of them up to date in this one task, and leave each finished on its own branch. Stella applies them by itself as soon as you finish.

Follow the "Rebase, merge, or undo for the user" section of the modify-stella skill, the "stale draft" case, for each: \`git worktree add "$STELLA_DRAFTS_DIR/<name>" draft/<name>\` (no \`-b\`), rebase, resolve, check, finish.

${STALE_STACK}

${staleDraftSections(drafts, head)}

${STALE_KEEP} Your report covers all of them in a sentence or two.`,
  };
};

/** More drafts for a task that is already bringing others up to date. */
export const moreStaleDraftsNote = (drafts: StaleDraft[], head: string): string =>
  `The user pressed Update on ${drafts.length === 1 ? "one more finished change" : `${drafts.length} more finished changes`} that no longer fit${drafts.length === 1 ? "s" : ""} the current version. Bring ${drafts.length === 1 ? "it" : "them"} up to date in this same task, the way your brief says, after the ones you have, stacked on its finished branch (\`git rebase draft/<the one before>\`) so they go in together.

${staleDraftSections(drafts, head)}

${STALE_KEEP}`;
const REJECTED_ERROR_CHARS = 4_000;

export const rejectedDraftNote = (name: string, error: string): string =>
  `Stella added your finished change (\`draft/${name}\`) and the window could not show it, so Stella took it back by itself. Nothing is broken for the user; the change is simply not in, and its card says so.

What went wrong:

\`\`\`
${error.trim().slice(0, REJECTED_ERROR_CHARS)}
\`\`\`

Reopen the draft (\`git worktree add "$STELLA_DRAFTS_DIR/${name}" draft/${name}\`, no \`-b\`), fix it, look at it in the preview, and finish again as the modify-stella skill says. Tell the user briefly that it needed a fix and is in now, or what stops it.`;

export const undoBrief = (args: {
  sha: string;
  base: string;
  subject: string;
  head: string;
  conflicts: string[];
  buildOutput?: string;
}): AgentBrief => ({
  description: `Undo "${args.subject}"`,
  prompt: `The user asked to undo a change to Stella, and it cannot be lifted out mechanically: ${
    args.buildOutput !== undefined
      ? "taking it out leaves Stella unable to build or its runtime unable to start, so work that came after it depends on it."
      : "work that came after it builds on it."
  }

Follow the "Rebase, merge, or undo for the user" section of the modify-stella skill, the "undo that conflicts or doesn't build" case: start a draft named \`undo-${args.sha.slice(0, 12)}\`, \`git revert --no-edit ${args.base}..${args.sha}\`, resolve, check, finish. Finish it the normal way and tell the user it is ready — this one they apply themselves, because what to keep of the later work is a judgement and they should see it first.

State the app established, so you do not have to:

- Change to undo: the commits in \`${args.base}..${args.sha}\` (they arrived together) — "${args.subject}"
- This checkout's HEAD: \`${args.head}\`
- Files later work and this undo disagree about: ${args.conflicts.length}

${
  args.conflicts.length > 0
    ? `Disagreeing files:
${listing(args.conflicts)}

`
    : ""
}${
  args.buildOutput !== undefined
    ? `The check of HEAD with the change taken out:

\`\`\`
${args.buildOutput}
\`\`\`

`
    : ""
}Take out what the change did, and keep the later work that was built on it working. If the two are genuinely incompatible, say so in your completion rather than quietly dropping either.`,
});

export const unstartedDraftNote = (name: string, output: string, takenBack: boolean): string =>
  `${
    takenBack
      ? `Your finished change (\`draft/${name}\`) went in, and Stella's runtime could not start with it, so Stella took it back by itself and started again on the version before it.`
      : `Stella checked your finished change (\`draft/${name}\`) before adding it, and Stella's runtime does not start with it, so it was not added.`
  } Nothing is broken for the user; the change is simply not in.

What the start check said:

\`\`\`
${output.trim().slice(0, REJECTED_ERROR_CHARS)}
\`\`\`

Reopen the draft (\`git worktree add "$STELLA_DRAFTS_DIR/${name}" draft/${name}\`, no \`-b\`), fix it, run \`bun packages/runtime/headless/start-check.ts\` in it until it passes, and finish again as the modify-stella skill says. Tell the user briefly that it needed a fix and is in now, or what stops it.`;