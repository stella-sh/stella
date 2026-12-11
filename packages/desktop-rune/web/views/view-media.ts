// The microphone and speech to text for Stella Views in a browser (the web chat and share links): `stella.record()`
// captures through getUserMedia, resampled to the 16 kHz mono 16-bit PCM every Stella microphone gives, into a WAV
// the page holds (a blob: URL plays it in <Audio>); `stella.transcribe()` goes through the chat's dictation routes
// (it needs someone signed in to Stella).
import { RECORDING, createViewRecorders, wavHeader, type RecordingMic, type RecordingSink } from "@stella/views/recording";
import { TRANSCRIBE_DOWNLOAD_BYTES, VIEW_FILE_LIMITS, audioSourceOf, base64Size, base64ToBytes, fileContentOf, type ViewDriveClient } from "@stella/views/picked-files";
import type { ViewCapabilities } from "@stella/views/session";
import type { BrowserFileStore } from "./view-files";

const TRANSCRIBE_PER_MINUTE = 20;

type Legacy = { webkitAudioContext?: typeof AudioContext };

/** The browser's microphone as 16 kHz mono s16le chunks. */
function browserMic(): RecordingMic | null {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
  const Context = globalThis.AudioContext ?? (globalThis as Legacy).webkitAudioContext;
  if (!Context) return null;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let node: ScriptProcessorNode | null = null;
  const close = () => {
    node?.disconnect();
    node = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    void context?.close().catch(() => undefined);
    context = null;
  };
  return {
    async start({ audio, failed }) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (error) {
        const name = (error as DOMException)?.name;
        throw new Error(name === "NotAllowedError" ? "The microphone isn't allowed for this page" : name === "NotFoundError" ? "There's no microphone here" : "The microphone couldn't be opened");
      }
      context = new Context();
      const source = context.createMediaStreamSource(stream);
      // ScriptProcessor needs no module file (an AudioWorklet would), and every browser has it.
      node = context.createScriptProcessor(4096, 1, 1);
      const ratio = context.sampleRate / RECORDING.rate;
      // Samples an output sample still needs from the next block, and where the next output sample starts in them.
      let carry = new Float32Array(0);
      let position = 0;
      node.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const samples = new Float32Array(carry.length + input.length);
        samples.set(carry, 0);
        samples.set(input, carry.length);
        const count = Math.max(0, Math.floor((samples.length - position) / ratio));
        const out = new Int16Array(count);
        for (let i = 0; i < count; i++) {
          // Averages the samples each output sample covers (a simple low-pass before taking fewer of them).
          const from = position + i * ratio;
          const a = Math.floor(from);
          const b = Math.min(samples.length, Math.max(a + 1, Math.floor(from + ratio)));
          let sum = 0;
          for (let j = a; j < b; j++) sum += samples[j]!;
          const v = sum / (b - a);
          out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
        }
        const next = position + count * ratio;
        const kept = Math.min(samples.length, Math.floor(next));
        carry = samples.slice(kept);
        position = next - kept;
        if (count) audio(new Uint8Array(out.buffer));
      };
      source.connect(node);
      // A ScriptProcessor runs only while connected to the output; it writes silence there.
      node.connect(context.destination);
      stream.getAudioTracks()[0]?.addEventListener("ended", () => failed("The microphone went away"));
      await context.resume().catch(() => undefined);
    },
    async stop() {
      close();
    },
  };
}

/** A recording kept in the page: a WAV File the view's `$file` handle names, and a blob: URL that plays it. */
function memorySink(store: BrowserFileStore, viewId: string, urls: (url: string) => string): RecordingSink {
  const parts: Uint8Array[] = [];
  return {
    write(chunk) {
      parts.push(chunk.slice());
    },
    async finish({ bytes, seconds, name }) {
      const file = new File([wavHeader(bytes) as Uint8Array<ArrayBuffer>, ...(parts as Uint8Array<ArrayBuffer>[])], name, { type: "audio/wav", lastModified: Date.now() });
      parts.length = 0;
      const id = store.held.hold(viewId, file);
      return { id, name, type: "audio/wav", size: file.size, duration: seconds, src: urls(URL.createObjectURL(file)) };
    },
    discard() {
      parts.length = 0;
    },
  };
}

/** 16 kHz mono WAV of what a view handed `transcribe`, decoded by the browser when it isn't one already. */
async function wavFor(raw: unknown, store: BrowserFileStore, viewId: string, drive: ViewDriveClient | null): Promise<ArrayBuffer> {
  const linked = audioSourceOf(raw);
  const content = linked ? null : fileContentOf(raw, "audio");
  let blob: Blob;
  if (linked) {
    let url = linked.kind === "url" ? linked.url.href : "";
    if (linked.kind === "drive") {
      if (!drive) throw new Error("transcribe reads kept files only while you're signed in to Stella");
      url = (await drive.call("drive.fileUrl", { path: linked.path })).url;
    }
    const response = await fetch(url, { credentials: "omit" }).catch(() => null);
    if (!response?.ok) throw new Error("transcribe couldn't read that audio here");
    if (Number(response.headers.get("content-length") ?? 0) > TRANSCRIBE_DOWNLOAD_BYTES) throw new Error("That audio is too long to transcribe");
    blob = await response.blob();
  } else if (content!.kind === "held") blob = store.held.get(viewId, content!.id);
  else if (content!.kind === "bytes") {
    if (base64Size(content!.base64) > VIEW_FILE_LIMITS.readBytes) throw new Error(`Bytes from a view can be up to ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB: pass a recording or a picked file instead`);
    blob = new Blob([base64ToBytes(content!.base64) as Uint8Array<ArrayBuffer>]);
  } else throw new Error("transcribe takes a recording, a picked file, audio bytes, a kept file's src or an https link");
  if (blob.size > TRANSCRIBE_DOWNLOAD_BYTES) throw new Error("That audio is too long to transcribe");
  const bytes = await blob.arrayBuffer();
  const head = new Uint8Array(bytes, 0, Math.min(44, bytes.byteLength));
  const tag = (o: number) => String.fromCharCode(...head.subarray(o, o + 4));
  if (head.length >= 44 && tag(0) === "RIFF" && tag(8) === "WAVE") {
    const view = new DataView(bytes);
    if (view.getUint16(22, true) === 1 && view.getUint32(24, true) === RECORDING.rate && view.getUint16(34, true) === 16) return bytes;
  }
  // Anything else the browser can decode (MP3, M4A, WebM, other WAVs), resampled offline.
  const Offline = globalThis.OfflineAudioContext;
  if (!Offline) throw new Error("This browser can't read that audio");
  const decoded = await new Offline(1, 1, 44_100).decodeAudioData(bytes.slice(0)).catch(() => null);
  if (!decoded) throw new Error("That audio couldn't be read");
  if (decoded.duration > RECORDING.maxSeconds) throw new Error("That audio is too long to transcribe");
  const length = Math.ceil(decoded.duration * RECORDING.rate);
  const offline = new Offline(1, Math.max(1, length), RECORDING.rate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = (await offline.startRendering()).getChannelData(0);
  const pcm = new Int16Array(rendered.length);
  for (let i = 0; i < rendered.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(rendered[i]! * 32767)));
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(wavHeader(pcm.byteLength), 0);
  out.set(new Uint8Array(pcm.buffer), 44);
  return out.buffer;
}

export function browserMediaCapabilities(store: BrowserFileStore, drive: () => ViewDriveClient | null = () => null): { capabilities: ViewCapabilities; closeView(viewId: string): void; stopView(viewId: string): void } {
  // The blob: URLs each view's recordings play from, let go when the view closes.
  const urlsByView = new Map<string, string[]>();
  const recorders = createViewRecorders({
    mic: () => browserMic(),
    unavailable: "This browser has no microphone a view can use",
    sink: (viewId) =>
      memorySink(store, viewId, (url) => {
        urlsByView.set(viewId, [...(urlsByView.get(viewId) ?? []), url]);
        return url;
      }),
  });
  const transcribed = new Map<string, number[]>();
  return {
    capabilities: {
      ...recorders.capabilities,
      transcribe: async ([audio], context) => {
        const at = performance.now();
        const recent = (transcribed.get(context.viewId) ?? []).filter((t) => at - t < 60_000);
        if (recent.length >= TRANSCRIBE_PER_MINUTE) throw new Error(`transcribe is limited to ${TRANSCRIBE_PER_MINUTE} calls a minute per view`);
        transcribed.set(context.viewId, [...recent, at]);
        const wav = await wavFor(audio, store, context.viewId, drive());
        const { viewTranscript } = await import("../../ui/views/view-transcribe");
        return await viewTranscript(wav);
      },
    },
    stopView: recorders.stopView,
    closeView(viewId) {
      recorders.closeView(viewId);
      for (const url of urlsByView.get(viewId) ?? []) URL.revokeObjectURL(url);
      urlsByView.delete(viewId);
    },
  };
}
