let splashGone = false;
let transcriptSettled = false;
let told = false;

const tell = () => {
  if (told || !splashGone || !transcriptSettled) return;
  told = true;
  globalThis.stella?.command?.({ cmd: "lastFrame.live" });
};

export function noteSplashGone(): void {
  splashGone = true;
  tell();
}

export function noteReadiness(phase: string, outcome?: string): void {
  if (phase === "cloud.transcript-shown" || (phase === "cloud.cache-read" && outcome !== "hit")) {
    transcriptSettled = true;
    tell();
  }
}