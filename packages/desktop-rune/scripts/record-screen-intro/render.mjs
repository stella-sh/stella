// Renders film.html into Record screen's first-use clip, with no packages: any Chrome over CDP.
//   node render.mjs --cdp http://127.0.0.1:9333 --out ../../public/record-screen-intro.mp4 [--subs 5]
//   node render.mjs --cdp … --still 3.6 --out still.jpg
// Frames are screenshots at 1280x720; --subs shots per frame are averaged (motion blur, avg.py) and
// streamed raw into the encoder: `swarm-render pipe` (the Mac's VideoToolbox lane) when it's there,
// else ffmpeg. Nothing is written to disk but the result.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const cdpUrl = arg("--cdp", "http://127.0.0.1:9333");
const out = path.resolve(arg("--out", path.join(HERE, "../../public/record-screen-intro.mp4")));

const { webSocketDebuggerUrl } = await (await fetch(`${cdpUrl}/json/version`)).json();
const ws = new WebSocket(webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const waiting = new Map();
const events = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
  } else if (msg.method) events.push(msg);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++nextId;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
const evaluate = async (expression) => {
  const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
try {
  await page("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await page("Page.navigate", { url: `file://${path.join(HERE, "film.html")}` });
  let info = null;
  for (let i = 0; i < 300 && !info; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    info = await evaluate("window.__ready ?? null").catch(() => null);
  }
  if (!info) throw new Error("film.html never became ready");
  const shot = async (t) => {
    await evaluate(`window.__seek(${t})`);
    const { data } = await page("Page.captureScreenshot", { format: "jpeg", quality: 95, clip: { x: 0, y: 0, width: 1280, height: 720, scale: 1 } });
    return Buffer.from(data, "base64");
  };
  if (process.argv.includes("--still")) {
    fs.writeFileSync(out, await shot(Number(arg("--still"))));
  } else {
    const subs = Number(arg("--subs", 5));
    const shutter = 0.5;
    const viaLane = spawnSync("sh", ["-c", "command -v swarm-render"]).status === 0;
    const avg = spawn("python3", [path.join(HERE, "avg.py"), String(subs)], { stdio: ["pipe", "pipe", "inherit"] });
    const enc = viaLane
      ? spawn("swarm-render", ["pipe", out, "--size", "1280x720", "--fps", String(info.fps), "--pix", "rgb24", "--codec", "h264", "--q", arg("--q", "58")], { stdio: ["pipe", "inherit", "inherit"] })
      : spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "1280x720", "-r", String(info.fps), "-i", "-", "-c:v", "libx264", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], { stdio: ["pipe", "inherit", "inherit"] });
    avg.stdout.pipe(enc.stdin);
    const write = (buf) => new Promise((r) => (avg.stdin.write(buf) ? r() : avg.stdin.once("drain", r)));
    const frames = Math.round(info.dur * info.fps);
    for (let i = 0; i < frames; i += 1) {
      for (let k = 0; k < subs; k += 1) {
        const jpg = await shot((i + ((k + 0.5) / subs - 0.5) * shutter) / info.fps);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(jpg.length);
        await write(len);
        await write(jpg);
      }
      if (i % 120 === 0) console.log(`frame ${i} / ${frames}`);
    }
    avg.stdin.end();
    await new Promise((r) => enc.on("close", r));
  }
  console.log(out);
} finally {
  await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  ws.close();
}