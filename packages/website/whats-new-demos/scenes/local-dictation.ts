// #82: dictation on Windows and Linux runs on your computer. While you talk the message box records
// as it always has; press stop and the words are in the box 121 ms later (the measured median from
// key-up to text), with no API key and nothing sent anywhere to be transcribed.
import { dictationWaveformBarCount, dictationWaveformBarLook, DICTATION_WAVEFORM_BAR_MS, DICTATION_WAVEFORM_BAR_WIDTH, DICTATION_WAVEFORM_STRIDE } from "../../../contracts/dictation-waveform";
import { at, chatBubble, composer, COMPOSER, demo, div, font, icon, press, springSamples, text, ticker, v } from "../kit";

const WIN = { w: 640, h: 750 };
/** The composer while dictating (Composer.tsx): field 36, its + row 40 and the dictation bar 54, 8 apart, inside a 1pt glass edge. */
const FIELD_H = 36;
const EXPANDED_H = 1 + FIELD_H + 8 + 40 + 8 + 54 + 1;
const RADIUS = 20;
const GLIDE = springSamples(320, 0);
const SPOKEN = "Turn Thursday's meeting notes into a to-do list and send it to my phone.";
const STOP_AT = 2300;
const TEXT_MS = 121;

/** A spoken sentence as the recorder hears it: words of a few syllables, short pauses between. */
function speechLevel(bar: number) {
  const hash = (n: number) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  const cycle = 9;
  const pos = ((bar % cycle) + cycle) % cycle;
  const word = Math.floor(bar / cycle);
  if (pos >= 6 + Math.floor(hash(word) * 2)) return 0;
  const syllable = Math.sin(((pos + 0.5) / 6.5) * Math.PI);
  return Math.min(1, 0.22 + 0.62 * syllable * (0.65 + 0.35 * hash(bar)) + 0.12 * hash(word + 50));
}

demo({
  world: WIN,
  camera: { x: 0, y: 350, w: 640, h: 400 },
  focus: { y: 545 },
  build(scene) {
    const { root } = scene;
    const c = composer(root);
    const plus = c.pill.firstElementChild as HTMLElement;
    const shell = { x: c.box.x, w: c.box.w, bottom: c.box.y + c.box.h };

    // The words as they'll sit in the field, measured so the box can make room for them.
    const fieldW = shell.w - 2 - 32;
    const words = div({ ...at(1 + 16, 1 + 7, fieldW), ...font(15, 400, 22), color: v("text-strong"), whiteSpace: "normal", opacity: "0" });
    words.textContent = SPOKEN;
    c.pill.append(words);
    const wordsH = words.offsetHeight;
    const fieldH = Math.max(FIELD_H, wordsH + 14);
    const typedH = 1 + fieldH + 8 + 40 + 1;

    const ask = chatBubble(root, "assistant", "Thursday's notes are in Documents. Want me to do anything with them?", 0, 470);
    const above = c.box.y + c.box.h - EXPANDED_H - 24;
    ask.el.style.top = `${above - ask.h}px`;
    const earlier = chatBubble(root, "user", "Where did I put Thursday's meeting notes?", 0, 420);
    earlier.el.style.top = `${above - ask.h - 14 - earlier.h}px`;

    // Dictating: the field (placeholder) and its + above, then the recording bar under a rule.
    const top = shell.bottom - EXPANDED_H;
    Object.assign(c.pill.style, { top: `${top}px`, height: `${EXPANDED_H}px`, borderRadius: `${RADIUS}px` });
    const fieldPos = { x: 1 + 16, y: 1 + 7 };
    const plusPos = { x: 1 + 8, y: 1 + FIELD_H + 8 + 2 };
    c.input.style.translate = `${fieldPos.x - 53}px ${fieldPos.y - 12}px`;
    plus.style.translate = `${plusPos.x - 9}px ${plusPos.y - 7}px`;
    c.mic.style.opacity = "0";
    c.send.style.opacity = "0";

    const control = (child: Node) => div({ width: 32, height: 32, borderRadius: 16, flex: "none", display: "flex", alignItems: "center", justifyContent: "center", background: `color-mix(in oklab, ${v("text-base")} 7%, transparent)`, position: "relative" }, child);
    const stop = control(icon("Check", 18, v("text-strong")));
    const wave = `color-mix(in oklab, ${v("text-base")} 70%, transparent)`;
    const time = text("0:03", { ...font(12), fontFeatureSettings: "'tnum' 1", color: wave, padding: "0 4px", flex: "none" });
    const barsBox = div({ position: "relative", flex: "1 1 0", minWidth: "0", height: 32, overflow: "hidden" });
    const recording = div(
      { ...at(1, 1 + FIELD_H + 8 + 40 + 8), right: "1px", height: 54, boxSizing: "border-box", borderTop: `1px solid color-mix(in oklab, ${v("border")} 50%, transparent)`, padding: "8px 12px 9px", display: "flex", alignItems: "center", gap: 8 },
      barsBox, time,
      control(icon("X", 16, `color-mix(in oklab, ${v("text-base")} 75%, transparent)`)),
      stop,
      control(icon("ArrowUp", 16, v("text-strong"), 2.5)),
    );
    c.pill.append(recording);

    const barsW = barsBox.offsetWidth;
    const dpr = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(barsW * dpr);
    canvas.height = 32 * dpr;
    Object.assign(canvas.style, { width: `${barsW}px`, height: "32px", display: "block" });
    barsBox.append(canvas);
    const ink = canvas.getContext("2d")!;
    const waveColor = getComputedStyle(time).color;
    const startedMs = 3100;
    const drawWave = (ms: number) => {
      const recorded = startedMs + ms;
      const head = Math.floor(recorded / DICTATION_WAVEFORM_BAR_MS);
      const progress = (recorded % DICTATION_WAVEFORM_BAR_MS) / DICTATION_WAVEFORM_BAR_MS;
      const w = DICTATION_WAVEFORM_BAR_WIDTH;
      ink.setTransform(dpr, 0, 0, dpr, 0, 0);
      ink.clearRect(0, 0, barsW, 32);
      ink.fillStyle = waveColor;
      for (let age = 0; age < dictationWaveformBarCount(barsW); age++) {
        const offset = (age + progress) * DICTATION_WAVEFORM_STRIDE;
        const x = barsW - offset - w;
        if (x + w <= 0) break;
        const look = dictationWaveformBarLook(speechLevel(head - age), offset, barsW, 32 * 0.94);
        ink.globalAlpha = look.opacity;
        ink.beginPath();
        ink.roundRect(x, (32 - look.height) / 2, w, look.height, w / 2);
        ink.fill();
      }
      ink.globalAlpha = 1;
      time.textContent = `0:${String(Math.floor(recorded / 1000)).padStart(2, "0")}`;
    };
    drawWave(0);

    // The tag that says where the words came from, beside the box once they land.
    const tag = text(`On this computer · ${TEXT_MS} ms`, { ...at(shell.x + 18, shell.bottom - typedH - 22), ...font(12, 500, 16), color: v("text-weaker"), opacity: "0" });
    root.append(tag);
    return { c, plus, words, recording, stop, shell, fieldPos, plusPos, typedH, drawWave, tag, rows: [ask, earlier] };
  },
  async play({ clock }, r) {
    ticker(clock, STOP_AT, r.drawWave, STOP_AT);
    await clock.wait(STOP_AT);
    // Stop and transcribe: the recording ends and the words are in the box a moment later.
    press(clock, r.stop);
    await clock.wait(TEXT_MS);
    r.recording.style.display = "none";
    r.c.input.style.opacity = "0";
    const glide = (from: number, to: number) => GLIDE.offsets.map((offset, i) => {
      const h = from + (to - from) * GLIDE.values[i]!;
      return { offset, top: `${r.shell.bottom - h}px`, height: `${h}px` };
    });
    clock.animate(r.c.pill, glide(EXPANDED_H, r.typedH), { duration: GLIDE.total });
    const lift = EXPANDED_H - r.typedH;
    for (const b of r.rows) clock.animate(b.el, GLIDE.offsets.map((offset, i) => ({ offset, translate: `0 ${lift * GLIDE.values[i]!}px` })), { duration: GLIDE.total });
    const rowY = r.typedH - 1 - 40 + 2;
    clock.animate(r.plus, [{ translate: r.plus.style.translate }, { translate: `${r.plusPos.x - 9}px ${rowY - 7}px` }], { duration: GLIDE.total, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    for (const el of [r.c.mic, r.c.send]) clock.animate(el, [{ opacity: 0, translate: `0 ${rowY - 8}px` }, { opacity: 1, translate: `0 ${rowY - 8}px` }], { duration: 200, delay: 60, easing: "ease-out" });
    clock.animate(r.words, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
    clock.animate(r.tag, [{ opacity: 0, translate: "0 4px" }, { opacity: 1, translate: "0 0" }], { duration: 220, delay: 120, easing: "ease-out" });
    await clock.wait(GLIDE.total + 1400);
  },
});
