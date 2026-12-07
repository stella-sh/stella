import { PRICE_LINE } from "@/lib/answers";
import type { Metadata } from "next";
import Link from "next/link";
import { Finale } from "@/components/landing/closing";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import { AnywhereVisual, DictationVisual, EveryComputerVisual, LiveVisual, WakeWordVisual } from "./visuals";
import styles from "./voice.module.css";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: "Voice",
  description:
    "Talk to Stella out loud: dictation transcribed on your computer or in Stella's cloud, an optional wake word, and live voice conversation.",
  alternates: { canonical: "/voice" },
  openGraph: websiteOpenGraph("/voice"),
};

export default function VoicePage() {
  return (
    <PageShell
      closing={
        <Finale
          title="Type less. Say more."
          body="Whether it's a quick note or a full conversation, Stella's ready the second you start talking — hands-free, on every computer."
          note={PRICE_LINE}
        />
      }
    >
      <section className={`${pg.hero} ${pg.center}`} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>Voice</p>
        <h1 className={pg.title}>
          Talk to Stella <em>out loud.</em>
        </h1>
        <p className={pg.lede}>
          Speak instead of type, or just say &quot;Hey Stella.&quot; Your words turn into text the moment you stop
          talking — hands-free, wherever you are.
        </p>
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="dictation">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>Dictation</p>
          <h2 id="dictation" className={pg.h2}>
            Your voice becomes text instantly.
          </h2>
          <p>
            Press the key and talk. Your words land in Stella&apos;s message box the moment you finish.
          </p>
        </div>
        <DictationVisual />
      </section>

      <section className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="anywhere">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>Anywhere</p>
          <h2 id="anywhere" className={pg.h2}>
            Talk to Stella from any app.
          </h2>
          <p>
            With another app in front, press the shortcut and Stella&apos;s desktop companion starts listening. Press it
            again and what you said goes to Stella, not into that app.{" "}
            <Link href="/ai/wispr-flow-alternative">How it compares with Wispr Flow and Handy</Link>.
          </p>
        </div>
        <AnywhereVisual />
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="every-computer">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>Every computer</p>
          <h2 id="every-computer" className={pg.h2}>
            It works on every computer.
          </h2>
          <p>
            On Windows and Linux, Stella transcribes on your own computer with its own speech engine when you&apos;re
            signed out or on Free. On a Mac, signed out, Apple&apos;s on-device speech recognition does it. Signed in
            on a Mac, or on a paid plan, Stella&apos;s cloud dictation takes over.
          </p>
        </div>
        <EveryComputerVisual />
      </section>

      <section className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="wake-word">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>Wake word</p>
          <h2 id="wake-word" className={pg.h2}>
            Just say &quot;Hey Stella.&quot;
          </h2>
          <p>
            Flip on the wake word and start talking with no clicking and no keyboard. It listens for &quot;Hey
            Stella&quot; right on your computer, stays off until you turn it on, and steps back the moment you say
            &quot;bye.&quot;
          </p>
        </div>
        <WakeWordVisual />
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="live">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>Live conversation</p>
          <h2 id="live" className={pg.h2}>
            Have a real conversation.
          </h2>
          <p>
            Talk back and forth like a phone call. Stella hears you in real time, answers out loud, and can even take
            a look at your screen when you ask her to.
          </p>
          <p className={styles.planNote}>
            Live conversation comes with every <Link href="/pricing">paid plan</Link>. Dictation, read-aloud and
            &quot;Hey Stella&quot; are on every plan.
          </p>
        </div>
        <LiveVisual />
      </section>
    </PageShell>
  );
}
