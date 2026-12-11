import { TaskClips } from "@/components/task-clip";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import { TASK_CLIPS } from "@/lib/task-clips";
import s from "./self-change-proof.module.css";

const PROMPT = "Make the send button and my message bubbles teal instead of blue.";

/**
 * One real self-change, recorded in Stella (public/clips/self-modification, stills in
 * public/proof/self-change): the ask, the app before and after, and the Undo card. Build d310fcbaa,
 * Claude Opus through Claude Code; the change was one commit to ui/theme/tokens.ts and
 * ui/chat/ComposerPrimitives.tsx in that copy's own source.
 */
export function SelfChangeProof() {
  return (
    <section className={s.proof} data-tone="light" data-bg="#ffffff" aria-labelledby="self-proof-title">
      <h2 id="self-proof-title" className={s.title}>
        One real change.
      </h2>
      <div className={s.ask}>
        <p className={s.askText}>“{PROMPT}”</p>
        <CopyPromptButton text={PROMPT} className={s.copy} />
      </div>
      <div className={s.pair}>
        <figure>
          <a href="/proof/self-change/before.jpg" target="_blank" rel="noopener">
            {/* eslint-disable-next-line @next/next/no-img-element -- real capture, served as-is */}
            <img src="/proof/self-change/before.jpg" alt="Stella before the change: a blue send button and blue message bubble" width={960} height={720} loading="lazy" decoding="async" />
          </a>
          <figcaption>Before: blue, as Stella ships.</figcaption>
        </figure>
        <figure>
          <a href="/proof/self-change/after.jpg" target="_blank" rel="noopener">
            {/* eslint-disable-next-line @next/next/no-img-element -- real capture, served as-is */}
            <img src="/proof/self-change/after.jpg" alt="Stella after the change: a teal send button and teal message bubbles, with an Undo card under the report" width={960} height={720} loading="lazy" decoding="async" />
          </a>
          <figcaption>After: teal, about 80 seconds later, with Undo on the card.</figcaption>
        </figure>
      </div>
      <TaskClips clips={[TASK_CLIPS.self]} className={s.clip} />
      <dl className={s.facts}>
        <div>
          <dt>What changed</dt>
          <dd>Stella’s own code. One change to two interface files, made while the app kept running, and live as soon as the task finished.</dd>
        </div>
        <div>
          <dt>How it goes back</dt>
          <dd>Undo on the card under the report restores the app as it was. Deeper changes wait for you to click Update.</dd>
        </div>
        <div>
          <dt>Not a theme, file or skill</dt>
          <dd>A theme picks from colours the app already has, a made file or app sits beside Stella, and a skill teaches it a task. Here the app itself was rewritten.</dd>
        </div>
        <div>
          <dt>Recorded on</dt>
          <dd>Stella build d310fcbaa, Claude Opus through Claude Code, Linux, in a test copy. The video cuts the wait; nothing is retouched.</dd>
        </div>
      </dl>
    </section>
  );
}
