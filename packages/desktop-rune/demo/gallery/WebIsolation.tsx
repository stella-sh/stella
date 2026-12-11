// Web frame isolation: a live page (an animation that reports its frame intervals, a text field, a
// select, a link, a counter) beside buttons that make its host fail the ways the isolation is proven
// against. The app keeps ticking; the page shows that it stopped, with a Reload.
// Run with STELLA_RUNE_APP=demo/gallery/WebIsolation.tsx.
import { useEffect, useState } from "react";

const PAGE = `<!doctype html><html><body style="margin:0;height:100vh;background:#0f172a;color:#e2e8f0;font:14px system-ui,sans-serif">
<div style="padding:16px;display:flex;flex-direction:column;gap:10px">
  <div id="fps">frames: 0</div>
  <div id="spin" style="width:40px;height:40px;background:#38bdf8;border-radius:8px"></div>
  <input id="field" placeholder="type here" style="font:14px sans-serif;padding:6px;width:220px">
  <select id="pick"><option>one</option><option>two</option><option>three</option></select>
  <a id="link" href="https://example.com/" style="color:#38bdf8">a link</a>
  <button id="count" style="width:120px">clicked 0</button>
  <div id="pid"></div>
  <div id="bits" style="display:flex">${Array.from({ length: 12 }, () => '<i style="display:block;width:24px;height:24px;background:#000"></i>').join("")}</div>
</div>
<script>
let n=0,last=0,iv=[],clicks=0;
const spin=document.getElementById("spin");
const bits=[...document.querySelectorAll("#bits i")];
// The frame number in binary, most significant first, for a screen recording to read back: a
// number lower than the one before it is an old frame shown again.
function frame(t){ if(last) iv.push(t-last); last=t; n++; spin.style.transform="rotate("+(n*4)+"deg)";
  bits.forEach((b,i)=>{ b.style.background=(n>>(11-i))&1?"#fff":"#000"; });
  if(iv.length>=60){ const s=[...iv].sort((a,b)=>a-b); const mean=iv.reduce((a,b)=>a+b,0)/iv.length;
    document.getElementById("fps").textContent="frames: "+n+" mean "+mean.toFixed(2)+" ms p99 "+s[Math.floor(s.length*0.99)].toFixed(2)+" ms";
    window.parent.postMessage({frames:iv.splice(0)},"*"); }
  requestAnimationFrame(frame); }
requestAnimationFrame(frame);
document.getElementById("count").onclick=()=>{clicks++;document.getElementById("count").textContent="clicked "+clicks;window.parent.postMessage({clicks},"*");};
document.getElementById("field").oninput=(e)=>window.parent.postMessage({field:e.target.value},"*");
document.getElementById("pick").onchange=(e)=>window.parent.postMessage({pick:e.target.value},"*");
</script></body></html>`;

const FAILS = ["killPage", "abort", "hang", "protocolError"] as const;

export function Root() {
  const [tick, setTick] = useState(0);
  const [status, setStatus] = useState("live");
  const [last, setLast] = useState("");
  const [frames, setFrames] = useState<number[]>([]);
  const [all, setAll] = useState<number[]>([]);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 16);
    return () => clearInterval(t);
  }, []);
  const mean = frames.length ? frames.reduce((a, b) => a + b, 0) / frames.length : 0;
  // The whole run's page frames: mean, p99 and frames that took over 1.5 refreshes.
  const sorted = [...all].sort((a, b) => a - b);
  const allMean = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 0;
  const p99 = sorted.length ? sorted[Math.floor(sorted.length * 0.99)] : 0;
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const drops = all.filter((x) => x > median * 1.5).length;
  return (
    <window id="main" title="web isolation" bg="#111214" w={960} h={640}>
      <row id="wi-root" w="full" h="full" gap={16} pad={16}>
        <col id="wi-frame" w={560} h="full" radius={12} clip={0}>
          <webview
            id="wi-web"
            w="full"
            h="full"
            html={PAGE}
            onMessage={(m) => {
              const d = m.data as { frames?: number[] };
              if (d.frames) {
                setFrames(d.frames);
                setAll((a) => a.concat(d.frames!));
              }
              else setLast(JSON.stringify(m.data));
            }}
            onCrashed={(e) => setStatus(`stopped: ${e.reason}`)}
            onReady={() => setStatus("live")}
          />
        </col>
        <col id="wi-side" grow={1} gap={10}>
          <text id="wi-tick" size={16} weight={600} color="#ececf1">{`app tick ${tick}`}</text>
          <box id="wi-bar" w={(tick % 60) * 5} h={8} radius={4} fill="#9333ea" />
          <text id="wi-status" size={13} color="#ececf1">{`page ${status}`}</text>
          <text id="wi-frames" size={12} color="#9a9ba3">{`page frames: mean ${mean.toFixed(2)} ms over ${frames.length}`}</text>
          <text id="wi-stats" size={12} color="#9a9ba3">{`run: ${all.length} frames, mean ${allMean.toFixed(2)} ms, p99 ${p99.toFixed(1)} ms, over 1.5x: ${drops}`}</text>
          <text id="wi-last" size={12} color="#9a9ba3">{`page said ${last}`}</text>
          {FAILS.map((what) => (
            <row
              key={what}
              id={`wi-${what}`}
              onPress={() => {
                void stella.engine.webview.debugHost("wi-web", what).catch((e: unknown) => setLast(String(e)));
              }}
              h={30}
              px={12}
              radius={8}
              fill="#2a2b30"
              align="center"
            >
              <text size={13} color="#ececf1">{what}</text>
            </row>
          ))}
          <row id="wi-reload" onPress={() => void stella.engine.webview.reload("wi-web")} h={30} px={12} radius={8} fill="#3b3c42" align="center">
            <text size={13} color="#ececf1">reload</text>
          </row>
        </col>
      </row>
    </window>
  );
}
