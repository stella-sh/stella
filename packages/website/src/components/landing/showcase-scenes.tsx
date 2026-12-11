"use client";

import { useId, useState, type MouseEvent } from "react";
import s from "./showcase-scenes.module.css";

export type SceneProps = {
  time: number;
  paused: boolean;
  playing?: boolean;
  reduced: boolean;
  onSeek: (nextTime: number) => void;
};

/* ───────────────────────────────────────────────────────────────────────────
   Crisp inline vector marks (zero extra network requests, retina sharp)
   ─────────────────────────────────────────────────────────────────────────── */

function StellaStarIcon({ size = 18 }: { size?: number }) {
  const gradId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: "none" }}>
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#32d5ff" />
          <stop offset="50%" stopColor="#6c63ff" />
          <stop offset="100%" stopColor="#d96bff" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradId})`}
        d="M12 1.8l2.55 4.4 5.1.15-2.42 4.5 2.42 4.5-5.1.15L12 19.9l-2.55-4.4-5.1-.15 2.42-4.5-2.42-4.5 5.1-.15L12 1.8z"
      />
      <rect x="9.3" y="9.2" width="1.8" height="3.2" rx="0.9" fill="#ffffff" />
      <rect x="12.9" y="9.2" width="1.8" height="3.2" rx="0.9" fill="#ffffff" />
    </svg>
  );
}

function ClaudeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: "none" }}>
      <g stroke="#d97757" strokeWidth="2.1" strokeLinecap="round">
        <line x1="12" y1="2.5" x2="12" y2="21.5" />
        <line x1="2.5" y1="12" x2="21.5" y2="12" />
        <line x1="5.2" y1="5.2" x2="18.8" y2="18.8" />
        <line x1="18.8" y1="5.2" x2="5.2" y2="18.8" />
      </g>
    </svg>
  );
}

function ChatGPTIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flex: "none" }}>
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.9" />
      <path
        d="M8.5 9.5L12 7.5l3.5 2v4L12 15.5l-3.5-2v-4z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M12 3.5v4M12 15.5v5M4.6 8l3.9 2.2M15.5 13.8l3.9 2.2M19.4 8l-3.9 2.2M8.5 13.8L4.6 16" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.85" />
    </svg>
  );
}

function GeminiIcon({ size = 14 }: { size?: number }) {
  const gradId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flex: "none" }}>
      <defs>
        <linearGradient id={gradId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1c7df2" />
          <stop offset="50%" stopColor="#7f6ce6" />
          <stop offset="100%" stopColor="#d96d8c" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradId})`}
        d="M20.6 11.5a13 13 0 01-4.3-2.9A13 13 0 0112.5 2.4a.5.5 0 00-1 0A13 13 0 017.7 8.6a13 13 0 01-4.3 2.9.5.5 0 000 1 13 13 0 014.3 2.9 13 13 0 013.8 6.2.5.5 0 001 0 13 13 0 013.8-6.2 13 13 0 014.3-2.9.5.5 0 000-1z"
      />
    </svg>
  );
}

function ArrowUpIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 12.5V3.5M4.2 7.2L8 3.5l3.8 3.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CloudIcon({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M7 18h10.2a3.8 3.8 0 00.6-7.55A5.5 5.5 0 007.2 8.9 4.5 4.5 0 007 18z"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function stopClick(e: MouseEvent) {
  e.stopPropagation();
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 1: INFINITE MEMORY
   ─────────────────────────────────────────────────────────────────────────── */

export function MemoryScene({ time, onSeek }: SceneProps) {
  const beat = time < 3.0 ? 0 : time < 6.0 ? 1 : 2;
  const activeModel = time < 6.2 ? "claude" : time < 8.1 ? "chatgpt" : "gemini";
  const activeMonth = time < 1.6 ? "Jun 7" : time < 2.8 ? "Nov 18" : "Today";

  const caption =
    beat === 0
      ? { lead: "Every message. Every month.", accent: "Still here." }
      : beat === 1
        ? { lead: "Months back.", accent: "Found in milliseconds." }
        : { lead: "Switch models.", accent: "Nothing forgotten." };

  const selectModel = (model: "claude" | "chatgpt" | "gemini", e: MouseEvent) => {
    e.stopPropagation();
    if (model === "claude") onSeek(4.6);
    if (model === "chatgpt") onSeek(6.8);
    if (model === "gemini") onSeek(8.6);
  };

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvas}>
        <div className={s.memoryLayout}>
          {/* Left timeline & recall rail */}
          <div className={s.memoryRail}>
            <div className={s.memoryMonths}>
              {(["Mar 14", "Jun 7", "Oct 13", "Nov 18", "Today"] as const).map((m) => (
                <div
                  key={m}
                  className={s.memoryMonthItem}
                  data-active={activeMonth === m || (beat === 1 && m === "Jun 7") || (beat === 2 && m === "Mar 14") ? "1" : "0"}
                >
                  <span className={s.memoryMonthDot} />
                  <span>{m}</span>
                </div>
              ))}
            </div>

            <div className={s.memoryRecallCard} data-show={beat >= 1 ? "1" : "0"}>
              <div className={s.memoryRecallMeta}>
                <span>{beat === 1 ? "Jun 7 recall" : "Mar 14 recall"}</span>
                <span>14 ms</span>
              </div>
              <div className={s.memoryRecallQuote}>
                {beat === 1
                  ? "“That Rioja at Marco’s was perfect. Remember it.”"
                  : "“Sam is allergic to peanuts, and I’m vegetarian.”"}
              </div>
            </div>
          </div>

          {/* Right Stella chat window */}
          <div className={s.appWindow}>
            <div className={s.appHeader}>
              <div className={s.appHeaderLeft}>
                <StellaStarIcon size={17} />
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>Stella</span>
              </div>
              <div className={s.modelSwitchBar} onClick={stopClick}>
                <button
                  type="button"
                  className={s.modelSwitchBtn}
                  data-active={activeModel === "claude" ? "1" : "0"}
                  onClick={(e) => selectModel("claude", e)}
                >
                  <ClaudeIcon size={12} />
                  <span>Claude</span>
                </button>
                <button
                  type="button"
                  className={s.modelSwitchBtn}
                  data-active={activeModel === "chatgpt" ? "1" : "0"}
                  onClick={(e) => selectModel("chatgpt", e)}
                >
                  <ChatGPTIcon size={12} />
                  <span>ChatGPT</span>
                </button>
                <button
                  type="button"
                  className={s.modelSwitchBtn}
                  data-active={activeModel === "gemini" ? "1" : "0"}
                  onClick={(e) => selectModel("gemini", e)}
                >
                  <GeminiIcon size={12} />
                  <span>Gemini</span>
                </button>
              </div>
            </div>

            <div className={s.memoryFeed}>
              {beat === 0 ? (
                <>
                  <div className={s.msgStamp}>Jun 7 · 9:14 PM</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>That Rioja at Marco’s was perfect. Remember it.</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>Saved: the 2021 Muga Rioja from Marco’s.</div>
                  </div>
                  <div className={s.msgStamp}>Oct 13 · 11:08 AM</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>Make my resume fit on one page.</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>Done. It’s in Documents as resume-one-page.pdf.</div>
                  </div>
                  {time >= 1.5 ? (
                    <>
                      <div className={s.msgStamp}>Nov 18 · 8:32 AM</div>
                      <div className={s.msgRowUser}>
                        <div className={s.bubbleUser}>Move my Thursday dentist to the morning.</div>
                      </div>
                      <div className={s.msgRowAssistant}>
                        <div className={s.bubbleAssistant}>Moved to Thursday at 9:15 AM.</div>
                      </div>
                    </>
                  ) : null}
                </>
              ) : beat === 1 ? (
                <>
                  <div className={s.msgStamp}>Nov 18</div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>Moved to Thursday at 9:15 AM.</div>
                  </div>
                  <div className={s.msgStamp}>Today · 12:56 PM</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>What was that wine I loved, ages ago?</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.modelAttribution}>
                      <ClaudeIcon size={11} />
                      <span>Claude</span>
                    </div>
                    <div className={`${s.bubbleAssistant} ${s.memoryHighlight}`}>
                      The 2021 Muga Rioja from Marco’s. You told me on June 7.
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>What was that wine I loved, ages ago?</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>The 2021 Muga Rioja from Marco’s. You told me on June 7.</div>
                  </div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>Anything Sam can’t eat?</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.modelAttribution}>
                      <ChatGPTIcon size={11} />
                      <span>ChatGPT</span>
                    </div>
                    <div className={s.bubbleAssistant}>Peanuts. You told me back in March.</div>
                  </div>
                  {activeModel === "gemini" ? (
                    <>
                      <div className={s.msgRowUser}>
                        <div className={s.bubbleUser}>Oh, and I’m vegetarian.</div>
                      </div>
                      <div className={s.msgRowAssistant}>
                        <div className={s.modelAttribution}>
                          <GeminiIcon size={11} />
                          <span>Gemini</span>
                        </div>
                        <div className={`${s.bubbleAssistant} ${s.memoryHighlight}`}>I know. Since March.</div>
                      </div>
                    </>
                  ) : null}
                </>
              )}
            </div>

            <div className={s.appComposer}>
              <span className={s.composerPlus}>+</span>
              <span className={s.composerPlaceholder}>Do anything</span>
              <span className={s.composerSend}>
                <ArrowUpIcon size={12} />
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className={s.captionBar}>
        <div className={s.caption}>
          {caption.lead} <span className={s.captionAccent}>{caption.accent}</span>
        </div>
        <div className={s.captionMeta}>Any model · Any plan</div>
      </div>
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 2: AGENTS & MEDIA (Fixes Bug #1 zero-bar & Bug #3 Mona Sans font)
   ─────────────────────────────────────────────────────────────────────────── */

const WAVE_HEIGHTS = [24, 52, 38, 68, 86, 44, 72, 95, 60, 48, 88, 76, 36, 66, 92, 54, 42, 78, 84, 50, 34, 62, 46, 28];

export function AgentsScene({ time, onSeek }: SceneProps) {
  const showMedia = time >= 5.2;
  const p1 = Math.min(100, Math.round(32 + (time / 4.5) * 68));
  const p2 = Math.min(100, Math.round(24 + (time / 4.8) * 76));
  const p3 = Math.min(100, Math.round(18 + (time / 4.2) * 82));

  const handoffText =
    time < 2.2
      ? { from: "Gemini → Claude", text: "Poster’s done. Tram on the cover." }
      : time < 3.8
        ? { from: "Claude → ChatGPT", text: "Casa Alfama held for six. Check it?" }
        : { from: "ChatGPT → Claude", text: "Checked. Peanut-free breakfast confirmed." };

  const teaserPct = Math.min(92, Math.max(18, ((time - 5.2) / 5.3) * 86));

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvas}>
        <div className={s.agentsLayout}>
          {/* Left: Stella thread */}
          <div className={`${s.appWindow} ${s.agentsChatHideMobile}`}>
            <div className={s.appHeader}>
              <div className={s.appHeaderLeft}>
                <StellaStarIcon size={17} />
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>Lisbon trip</span>
              </div>
              <div className={s.modelSwitchBar} onClick={stopClick}>
                <button
                  type="button"
                  className={s.modelSwitchBtn}
                  data-active={!showMedia ? "1" : "0"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(2.6);
                  }}
                >
                  Agents
                </button>
                <button
                  type="button"
                  className={s.modelSwitchBtn}
                  data-active={showMedia ? "1" : "0"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(7.4);
                  }}
                >
                  Media
                </button>
              </div>
            </div>

            <div className={s.appBody}>
              <div className={s.msgRowUser}>
                <div className={s.bubbleUser}>
                  Lisbon with the crew, Sat to Mon. Book a place for six, make a poster, a teaser and a soundtrack, and send it all to my phone.
                </div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <ClaudeIcon size={11} />
                  <span>Claude</span>
                </div>
                <div className={s.bubbleAssistant}>On it. Vegetarian for you, peanut-free for Sam.</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <ChatGPTIcon size={11} />
                  <span>ChatGPT</span>
                </div>
                <div className={s.bubbleAssistant}>Window seats on the 8:05, like always.</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <GeminiIcon size={11} />
                  <span>Gemini</span>
                </div>
                <div className={s.bubbleAssistant}>Staying in Alfama, the spot you saved in June.</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.bubbleAssistant}>
                  {showMedia ? "Done: poster, teaser and soundtrack are ready." : "Running 3 agents on 3 models. I’ll keep you posted."}
                </div>
              </div>
            </div>

            <div className={s.appComposer}>
              <span className={s.composerPlus}>+</span>
              <span className={s.composerPlaceholder}>Do anything</span>
              <span className={s.composerSend}>
                <ArrowUpIcon size={12} />
              </span>
            </div>
          </div>

          {/* Right: Live 3-agent orchestration -> Generated media + sleek dark zero-friction bar */}
          <div className={s.agentsRight}>
            {!showMedia ? (
              <div className={s.agentsStack}>
                <div className={s.agentCard} data-active="1">
                  <div className={s.agentCardTop}>
                    <div className={s.agentCardIdentity}>
                      <span className={s.agentIconBox}>
                        <GeminiIcon size={15} />
                      </span>
                      <div>
                        <div className={s.agentCardTitle}>Poster &amp; teaser</div>
                        <div className={s.agentCardModel}>Gemini</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p1 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p1 >= 100 ? "Dates on the poster ✓" : time > 2.2 ? "Poster done · cutting teaser" : "Sketching the poster…"}
                    </div>
                  </div>
                  <div className={s.agentProgressTrack}>
                    <div className={s.agentProgressFill} data-done={p1 >= 100 ? "1" : "0"} style={{ width: `${p1}%` }} />
                  </div>
                </div>

                <div className={s.agentCard} data-active={time > 1.8 ? "1" : "0"}>
                  <div className={s.agentCardTop}>
                    <div className={s.agentCardIdentity}>
                      <span className={s.agentIconBox}>
                        <ClaudeIcon size={15} />
                      </span>
                      <div>
                        <div className={s.agentCardTitle}>Booking</div>
                        <div className={s.agentCardModel}>Claude</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p2 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p2 >= 100 ? "Casa Alfama booked ✓" : time > 2.0 ? "Holding Casa Alfama for six" : "Comparing 41 places…"}
                    </div>
                  </div>
                  <div className={s.agentProgressTrack}>
                    <div className={s.agentProgressFill} data-done={p2 >= 100 ? "1" : "0"} style={{ width: `${p2}%` }} />
                  </div>
                </div>

                <div className={s.agentCard} data-active={time > 3.2 ? "1" : "0"}>
                  <div className={s.agentCardTop}>
                    <div className={s.agentCardIdentity}>
                      <span className={s.agentIconBox}>
                        <ChatGPTIcon size={15} />
                      </span>
                      <div>
                        <div className={s.agentCardTitle}>Itinerary &amp; checks</div>
                        <div className={s.agentCardModel}>ChatGPT</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p3 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p3 >= 100 ? "All checks passed ✓" : time > 2.8 ? "Peanut-free breakfast ✓" : "Drafting Sat–Mon…"}
                    </div>
                  </div>
                  <div className={s.agentProgressTrack}>
                    <div className={s.agentProgressFill} data-done={p3 >= 100 ? "1" : "0"} style={{ width: `${p3}%` }} />
                  </div>
                </div>

                <div className={s.agentHandoffBar}>
                  <span className={s.agentHandoffFrom}>{handoffText.from}</span>
                  <span>{handoffText.text}</span>
                </div>
              </div>
            ) : (
              <div className={s.mediaPanel}>
                <div className={s.mediaCardsGrid}>
                  <div className={s.mediaCard}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/landing/showcase/lisbon-tram.webp" alt="Generated Lisbon poster" className={s.mediaCardImg} />
                    <div className={s.mediaCardScrim} />
                    <div className={s.mediaCardFooter}>
                      <span className={s.mediaCardName}>poster.png</span>
                      <span className={s.mediaCardKind}>IMAGE</span>
                    </div>
                  </div>

                  <div className={s.mediaCard}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src="/landing/showcase/lisbon-tram.webp"
                      alt="Generated Lisbon teaser video"
                      className={`${s.mediaCardImg} ${s.mediaCardImgPan}`}
                    />
                    <div className={s.mediaCardScrim} />
                    <div className={s.teaserScrubber}>
                      <div className={s.teaserScrubberFill} style={{ width: `${teaserPct}%` }} />
                    </div>
                    <div className={s.mediaCardFooter}>
                      <span className={s.mediaCardName}>teaser.mp4</span>
                      <span className={s.mediaCardKind}>VIDEO</span>
                    </div>
                  </div>

                  <div className={`${s.mediaCard} ${s.soundtrackCard}`}>
                    <div className={s.soundtrackHeader}>
                      <span className={s.soundtrackTitle}>♪ Lisbon</span>
                      <span className={s.soundtrackMeta}>120 BPM · 1:20</span>
                    </div>
                    <div className={s.waveform} aria-hidden="true">
                      {WAVE_HEIGHTS.map((h, i) => (
                        <span
                          key={i}
                          className={s.waveBar}
                          style={{
                            height: `${h}%`,
                            animationDelay: `${(i % 7) * 90}ms`,
                          }}
                        />
                      ))}
                    </div>
                    <div className={s.mediaCardFooter}>
                      <span className={s.mediaCardName}>soundtrack</span>
                      <span className={s.mediaCardKind}>MUSIC</span>
                    </div>
                  </div>
                </div>

                {/* Refined dark hairline strip — replaces the old giant white pills */}
                <div className={s.zeroBar}>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>API keys</span>
                  </div>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>sign-ups</span>
                  </div>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>extra bills</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className={s.captionBar}>
        {!showMedia ? (
          <div className={s.caption}>
            Agents on different models. <span className={s.captionAccent}>Working together.</span>
          </div>
        ) : (
          <div className={s.caption}>
            Images, video, music. <span className={s.captionAccent}>Zero API keys.</span>
          </div>
        )}
        <div className={s.captionMeta}>3 agents · 3 models · 1 chat</div>
      </div>
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 3: BROWSER & FILES
   ─────────────────────────────────────────────────────────────────────────── */

const TRIP_FILES = [
  { name: "poster.png", size: "2.4 MB", tag: "IMG", color: "#3b82f6" },
  { name: "teaser.mp4", size: "8.1 MB", tag: "VID", color: "#8b5cf6" },
  { name: "soundtrack.mp3", size: "3.2 MB", tag: "AUD", color: "#ec4899" },
  { name: "itinerary.pdf", size: "126 KB", tag: "PDF", color: "#ea580c" },
  { name: "booking-SB-4417.pdf", size: "89 KB", tag: "PDF", color: "#16a34a" },
];

export function ComputerScene({ time }: SceneProps) {
  const beat = time < 4.2 ? 0 : time < 7.2 ? 1 : 2;
  const datesPicked = time >= 1.1;
  const guestsCount = time < 1.8 ? 2 : time < 2.4 ? 4 : 6;
  const booked = time >= 3.1;

  const cursorPos =
    time < 1.4
      ? { left: "36%", top: "68%" }
      : time < 2.6
        ? { left: "26%", top: "82%" }
        : { left: "78%", top: "82%" };

  const visibleFiles = Math.min(TRIP_FILES.length, Math.max(1, Math.floor((time - 4.0) / 0.45) + 1));
  const cloudDone = time >= 9.0;
  const cloudPct = Math.min(100, Math.max(28, Math.round(28 + ((time - 7.2) / 1.8) * 72)));

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvas}>
        {beat < 2 ? (
          <div className={s.computerSplit}>
            {/* Left Stella chat */}
            <div className={`${s.appWindow} ${s.computerChatHideMobile}`}>
              <div className={s.appHeader}>
                <div className={s.appHeaderLeft}>
                  <StellaStarIcon size={17} />
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>Stella</span>
                </div>
              </div>
              <div className={s.appBody}>
                <div className={s.msgRowUser}>
                  <div className={s.bubbleUser}>Book Casa Alfama for six, Sat to Mon, and save everything in a Lisbon trip folder.</div>
                </div>
                <div className={s.msgRowAssistant}>
                  <div className={s.bubbleAssistant}>Done: poster, teaser and soundtrack are ready.</div>
                </div>
                <div className={s.msgRowAssistant}>
                  <div className={s.bubbleAssistant}>
                    {beat === 0
                      ? booked
                        ? "Booked Casa Alfama, Sat–Mon for six. Saving confirmation…"
                        : "Opening staybook.com in your browser…"
                      : "Booked Casa Alfama, Sat–Mon for six ✓ Everything’s in Lisbon trip."}
                  </div>
                </div>
              </div>
              <div className={s.appComposer}>
                <span className={s.composerPlus}>+</span>
                <span className={s.composerPlaceholder}>Do anything</span>
                <span className={s.composerSend}>
                  <ArrowUpIcon size={12} />
                </span>
              </div>
            </div>

            {/* Right: Browser -> Files */}
            {beat === 0 ? (
              <div className={s.browserWindow}>
                <div className={s.browserChrome}>
                  <div className={s.windowDots}>
                    <span className={s.windowDot} style={{ background: "#ff5f57" }} />
                    <span className={s.windowDot} style={{ background: "#febc2e" }} />
                    <span className={s.windowDot} style={{ background: "#28c840" }} />
                  </div>
                  <div className={s.browserUrl}>staybook.com/lisbon/casa-alfama</div>
                </div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/casa-alfama.webp" alt="Casa Alfama in Lisbon" className={s.browserHero} />
                <div className={s.browserBody}>
                  <div>
                    <div className={s.browserTitle}>Casa Alfama</div>
                    <div className={s.browserSub}>River terrace · 3 bedrooms · sleeps 6 · €184/night</div>
                  </div>
                  <div>
                    <div className={s.browserFieldLabel}>DATES</div>
                    <div className={s.dateRow}>
                      <div className={s.dateChip} data-selected="0">Fri 11</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>Sat 12</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>Sun 13</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>Mon 14</div>
                    </div>
                  </div>
                  <div className={s.browserBottom}>
                    <div className={s.guestsControl}>
                      <span>{guestsCount} guests</span>
                      <span className={s.guestsPlus}>+</span>
                    </div>
                    <div className={s.reserveBtn} data-booked={booked ? "1" : "0"}>
                      {booked ? "Reserved ✓" : "Reserve"}
                    </div>
                  </div>
                </div>

                {/* Live Stella pointer */}
                <div className={s.stellaCursor} style={{ left: cursorPos.left, top: cursorPos.top }}>
                  <svg width="16" height="20" viewBox="0 0 16 20" fill="none" aria-hidden="true">
                    <path d="M1.5 1.5l12 9.2-5.4 1.1-2.6 5.2-4-15.5z" fill="#ffffff" stroke="#111318" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
                  <div className={s.stellaCursorTag}>✦ Stella</div>
                </div>
              </div>
            ) : (
              <div className={s.filesWindow}>
                <div className={s.appHeader}>
                  <div className={s.appHeaderLeft}>
                    <div className={s.windowDots}>
                      <span className={s.windowDot} />
                      <span className={s.windowDot} />
                      <span className={s.windowDot} />
                    </div>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>Lisbon trip</span>
                  </div>
                  <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.42)" }}>{visibleFiles} items</span>
                </div>
                <div className={s.filesList}>
                  {TRIP_FILES.map((file, idx) => {
                    const shown = idx < visibleFiles;
                    return (
                      <div
                        key={file.name}
                        className={s.fileRow}
                        data-highlight={idx === visibleFiles - 1 ? "1" : "0"}
                        style={{
                          opacity: shown ? 1 : 0,
                          transform: shown ? "translateY(0)" : "translateY(8px)",
                        }}
                      >
                        <div className={s.fileNameGroup}>
                          <span className={s.fileExt} style={{ background: file.color }}>
                            {file.tag}
                          </span>
                          <span>{file.name}</span>
                        </div>
                        <span className={s.fileSize}>{file.size}</span>
                      </div>
                    );
                  })}
                </div>
                <div
                  className={s.filesFooter}
                  style={{
                    opacity: visibleFiles >= TRIP_FILES.length ? 1 : 0,
                    transform: visibleFiles >= TRIP_FILES.length ? "translateY(0)" : "translateY(6px)",
                  }}
                >
                  ✓ Sent to your phone
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className={s.cloudTriad}>
            <div className={s.laptopShell}>
              <div className={s.laptopScreen}>
                <span className={s.laptopAsleepText}>Computer asleep</span>
              </div>
              <div className={s.laptopBase} />
              <span className={s.deviceSubLabel}>Your computer</span>
            </div>

            <div className={s.cloudNode}>
              <div className={s.cloudOrb}>
                <CloudIcon size={30} />
              </div>
              <span className={s.deviceSubLabel}>Cloud</span>
              <div className={s.cloudStatus} data-done={cloudDone ? "1" : "0"}>
                {cloudDone ? "✓ Teaser ready in the cloud" : `Rendering teaser · ${cloudPct}% · in the cloud`}
              </div>
            </div>

            <div className={s.miniPhone}>
              <div className={s.miniPhoneIsland} />
              <div className={s.miniPhoneDate}>Thursday, December 3</div>
              <div className={s.miniPhoneTime}>9:41</div>
              <div
                className={s.phoneNotification}
                style={{
                  opacity: cloudDone ? 1 : 0,
                  transform: cloudDone ? "translateY(0)" : "translateY(-10px)",
                }}
              >
                <div className={s.phoneNotifHead}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <StellaStarIcon size={13} />
                    Stella
                  </span>
                  <span style={{ fontSize: 10, color: "#6b7280", fontWeight: 500 }}>now</span>
                </div>
                <div className={s.phoneNotifBody}>
                  Lisbon is booked. Poster, teaser and soundtrack are ready.
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className={s.captionBar}>
        {beat < 2 ? (
          <div className={s.caption}>
            It uses your browser. <span className={s.captionAccent}>And your computer.</span>
          </div>
        ) : (
          <div className={s.caption}>
            Desktop, phone, cloud. <span className={s.captionAccent}>One Stella.</span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 4: ACROSS DEVICES (Fixes Bug #2: clean iPhone composer above keyboard)
   ─────────────────────────────────────────────────────────────────────────── */

const KB_ROW1 = ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"];
const KB_ROW2 = ["a", "s", "d", "f", "g", "h", "j", "k", "l"];
const KB_ROW3 = ["z", "x", "c", "v", "b", "n", "m"];
const ESSAY_PROMPT = "I forgot to upload my history essay — it’s on my PC";

export function DevicesScene({ time }: SceneProps) {
  const beat = time < 3.6 ? 0 : time < 7.2 ? 1 : 2;

  // Beat 0 typing progress on iPhone
  const sentOnPhone = time >= 2.1;
  const typedLen = sentOnPhone ? 0 : Math.min(ESSAY_PROMPT.length, Math.max(12, Math.floor((time / 2.0) * ESSAY_PROMPT.length)));
  const typedText = sentOnPhone ? "" : ESSAY_PROMPT.slice(0, typedLen);
  const activeKey = sentOnPhone ? "" : (ESSAY_PROMPT[Math.max(0, typedLen - 1)] ?? "").toLowerCase();

  // Beat 1 & 2 handoff state
  const moving = time >= 5.0 && time < 7.6;
  const onMac = time >= 6.4;
  const submitted = time >= 8.5;

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvas}>
        {beat === 0 ? (
          <div className={s.devicesStage}>
            <div className={s.iphoneFrame}>
              <div className={s.iphoneStatusBar}>
                <span>9:41</span>
                <span className={s.iphoneIsland} />
                <span>5G</span>
              </div>

              <div className={s.iphoneChatArea}>
                <div className={s.iphoneBubbleUser}>is the library open tomorrow?</div>
                <div className={s.iphoneBubbleStella}>Yes, 8 AM to 10 PM.</div>
                {sentOnPhone ? (
                  <>
                    <div className={s.iphoneBubbleUser}>{ESSAY_PROMPT}</div>
                    <div className={s.iphoneBubbleStella}>On it. Checking your PC.</div>
                  </>
                ) : null}
              </div>

              {/* Strictly above keyboard via flex column — zero overlap possible */}
              <div className={s.iphoneComposer}>
                <span className={s.composerPlus}>+</span>
                <span className={`${s.iphoneComposerText} ${sentOnPhone ? s.iphoneComposerMuted : ""}`}>
                  {sentOnPhone ? "Message Stella" : typedText}
                  {!sentOnPhone ? <span className={s.caret} /> : null}
                </span>
                <span className={s.composerSend}>
                  <ArrowUpIcon size={12} />
                </span>
              </div>

              <div className={s.iosKeyboard} aria-hidden="true">
                <div className={s.kbRow}>
                  {KB_ROW1.map((k) => (
                    <span key={k} className={s.kbKey} data-pressed={activeKey === k ? "1" : "0"}>
                      {k}
                    </span>
                  ))}
                </div>
                <div className={s.kbRow}>
                  {KB_ROW2.map((k) => (
                    <span key={k} className={s.kbKey} data-pressed={activeKey === k ? "1" : "0"}>
                      {k}
                    </span>
                  ))}
                </div>
                <div className={s.kbRow}>
                  <span className={`${s.kbKey} ${s.kbKeyWide}`}>⇧</span>
                  {KB_ROW3.map((k) => (
                    <span key={k} className={s.kbKey} data-pressed={activeKey === k ? "1" : "0"}>
                      {k}
                    </span>
                  ))}
                  <span className={`${s.kbKey} ${s.kbKeyWide}`}>⌫</span>
                </div>
                <div className={s.kbRow}>
                  <span className={`${s.kbKey} ${s.kbKeyWide}`}>123</span>
                  <span className={`${s.kbKey} ${s.kbKeySpace}`} data-pressed={activeKey === " " ? "1" : "0"}>
                    space
                  </span>
                  <span className={`${s.kbKey} ${s.kbKeyReturn}`}>return</span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={s.handoffGrid}>
            {/* Left: Windows PC */}
            <div className={`${s.machineCard} ${onMac ? s.machineCardHideMobile : ""}`}>
              <div className={s.machineScreen} data-active={!onMac ? "1" : "0"} data-dim={onMac ? "1" : "0"}>
                <div className={s.machineTopBar}>
                  <span>Windows PC · Documents</span>
                  <span style={{ color: !onMac ? "#f59e0b" : "rgba(255,255,255,0.4)" }}>
                    {time < 4.5 ? "Searching…" : "Not on this PC"}
                  </span>
                </div>
                <div className={s.machineBody}>
                  <div className={s.pcNotice}>
                    <div className={s.pcNoticeTitle}>Checked Documents, Desktop, Downloads</div>
                    <div className={s.pcNoticeSub}>History Essay - FINAL.docx not found on Windows PC</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant} style={{ maxWidth: "100%", fontSize: 12 }}>
                      {time < 4.9 ? "Not on your PC. Checking your MacBook…" : "Moving live task to MacBook Pro…"}
                    </div>
                  </div>
                </div>
              </div>
              <span className={s.deviceSubLabel} style={{ textAlign: "center" }}>
                Windows PC
              </span>
            </div>

            {/* Right: MacBook Pro */}
            <div className={`${s.machineCard} ${!onMac ? s.machineCardHideMobile : ""}`}>
              <div className={s.machineScreen} data-active={onMac ? "1" : "0"} data-dim={!onMac ? "1" : "0"}>
                <div className={s.machineTopBar}>
                  <span>MacBook Pro · Course Portal</span>
                  <span style={{ color: submitted ? "#4ade80" : onMac ? "#60a5fa" : "rgba(255,255,255,0.35)" }}>
                    {submitted ? "Submitted ✓" : onMac ? "Uploading…" : "Standing by"}
                  </span>
                </div>
                <div className={s.machineBody}>
                  <div className={s.portalCard}>
                    <div>
                      <div style={{ fontSize: 10, fontWeight: 620, color: "#64748b", marginBottom: 2 }}>HIST 201 · Modern History</div>
                      <div className={s.portalTitle}>Essay 3: The Industrial Revolution</div>
                    </div>
                    <div className={s.portalFileBox}>
                      <span>{onMac ? "History Essay - FINAL.docx" : "Drop your file here"}</span>
                      <span style={{ color: "#64748b", fontWeight: 500 }}>{onMac ? "418 KB" : ""}</span>
                    </div>
                    <div className={s.portalFooter}>
                      <span className={s.portalSubmitted}>
                        {submitted ? "✓ Submitted · Today 11:52 PM" : "Due today at 11:59 PM"}
                      </span>
                      <span className={s.portalSubmitBtn} data-done={submitted ? "1" : "0"}>
                        {submitted ? "Submitted" : "Submit"}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
              <span className={s.deviceSubLabel} style={{ textAlign: "center" }}>
                MacBook Pro
              </span>
            </div>

            {/* Teleporting live task pill gliding across */}
            <div
              className={s.teleportPill}
              style={{
                left: moving ? "50%" : onMac ? "68%" : "28%",
                transform: `translate(-50%, -50%) scale(${moving ? 1.04 : 0.94})`,
                opacity: moving ? 1 : 0,
              }}
            >
              <StellaStarIcon size={15} />
              <span>Upload history essay · Moving to Mac</span>
            </div>
          </div>
        )}
      </div>

      <div className={s.captionBar}>
        {beat === 0 ? (
          <div className={s.caption}>
            Start on your phone. <span className={s.captionAccent}>One conversation.</span>
          </div>
        ) : beat === 1 ? (
          <div className={s.caption}>
            Wrong computer? <span className={s.captionAccent}>The task moves.</span>
          </div>
        ) : (
          <div className={s.caption}>
            PC to Mac. <span className={s.captionAccent}>Without stopping.</span>
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 5: CHANGES ITSELF
   ─────────────────────────────────────────────────────────────────────────── */

const DEPARTURES = [
  { task: "LISBON STAY", status: "SHORTLISTED", meta: "4 PLACES", amber: true },
  { task: "DINNER X6  ", status: "BOOKED     ", meta: "SAT 21:00", amber: true },
  { task: "FLIGHTS    ", status: "WATCHING   ", meta: "€212     ", amber: true },
  { task: "LAUNCH FILM", status: "RENDERING  ", meta: "65%      ", amber: true },
];

function FlapWord({ text, amber = false }: { text: string; amber?: boolean }) {
  return (
    <span className={s.flapGroup}>
      {text.split("").map((ch, idx) => (
        <span key={idx} className={`${s.flapTile} ${amber ? s.flapTileAmber : ""}`}>
          {ch === " " ? "\u00A0" : ch}
        </span>
      ))}
    </span>
  );
}

type StayCard = {
  id: string;
  name: string;
  detail: string;
  img: string;
};

const STAY_CARDS: readonly StayCard[] = [
  { id: "casa-alfama", name: "Casa Alfama", detail: "River terrace · €184/night", img: "/landing/showcase/casa-alfama.webp" },
  { id: "bairro-loft", name: "Bairro Loft", detail: "Three bedrooms · €152/night", img: "/landing/showcase/lisbon-tram.webp" },
  { id: "principe-real", name: "Príncipe Real", detail: "Big kitchen · €171/night", img: "/landing/showcase/casa-alfama.webp" },
  { id: "lx-rooftop", name: "LX Rooftop", detail: "Sunset views · €139/night", img: "/landing/showcase/lisbon-tram.webp" },
];

export function ChangesScene({ time }: SceneProps) {
  const [cardIndex, setCardIndex] = useState(0);
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const [hasSwiped, setHasSwiped] = useState(false);
  const beat = time < 2.6 ? 0 : time < 5.6 ? 1 : time < 8.4 ? 2 : 3;

  // Brief hot-reload focus blur right as Stella rewrites herself
  const blurring =
    (time > 2.45 && time < 2.78) ||
    (time > 5.45 && time < 5.78) ||
    (time > 8.25 && time < 8.58);

  const promptText =
    beat === 0
      ? "make the emoji actually move"
      : beat === 1
        ? "turn these into cards I can swipe"
        : beat === 2
          ? "show my tasks up here like a departures board"
          : "now turn into a tiny planet where my tasks live";

  const showPrompt =
    (time >= 0.3 && time < 2.1) ||
    (time >= 2.75 && time < 4.2) ||
    (time >= 5.7 && time < 7.0) ||
    (time >= 8.3 && time < 9.3);

  const frontCard = STAY_CARDS[cardIndex]!;
  const backCard = STAY_CARDS[(cardIndex + 1) % STAY_CARDS.length]!;
  const autoSavedFront = !hasSwiped && cardIndex === 0 && time >= 4.2;
  const isFrontSaved = Boolean(savedIds[frontCard.id]) || autoSavedFront;
  const savedCount = Object.values(savedIds).filter(Boolean).length + (!hasSwiped && autoSavedFront ? 1 : 0);

  const handleSaveCard = () => {
    setHasSwiped(true);
    setSavedIds((prev) => ({ ...prev, [frontCard.id]: true }));
    setCardIndex((idx) => (idx + 1) % STAY_CARDS.length);
  };

  const handleNextCard = () => {
    setHasSwiped(true);
    setSavedIds((prev) => {
      if (!prev[frontCard.id]) return prev;
      const next = { ...prev };
      delete next[frontCard.id];
      return next;
    });
    setCardIndex((idx) => (idx + 1) % STAY_CARDS.length);
  };

  return (
    <div className={s.scene}>
      {beat === 3 ? (
        <div className={s.sceneCanvasFull}>
          <div className={s.planetScene} style={{ filter: blurring ? "blur(8px)" : "none" }}>
            <div className={s.planetStellaTop}>
              <StellaStarIcon size={28} />
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/landing/showcase/tiny-planet.webp" alt="Miniature 3D Lisbon planet" className={s.planetImg} />

            <div className={`${s.planetCallout} ${s.planetCalloutTL}`}>
              Saved Casa Alfama, check-in 3pm
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutTR}`}>
              Fare just dropped to €198
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutBL}`}>
              Table for six, Saturday 21:00
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutBR}`}>
              Render 72%, one minute left
            </div>
          </div>

          <div className={s.captionBarOverlay}>
            <div className={s.caption}>
              Or a tiny planet. <span className={s.captionAccent}>Where your tasks live.</span>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className={s.sceneCanvas}>
            <div className={s.changesWrap}>
              {showPrompt ? (
                <div className={s.changesPromptPill}>
                  <span>{promptText}</span>
                  <span className={s.promptPillSend}>
                    <ArrowUpIcon size={11} />
                  </span>
                </div>
              ) : null}

              <div
                className={`${s.appWindow} ${s.changesWindow}`}
                style={{ filter: blurring ? "blur(8px)" : "none" }}
              >
                <div className={s.appHeader}>
                  <div className={s.appHeaderLeft}>
                    <StellaStarIcon size={17} />
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>Stella</span>
                  </div>
                  <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)" }}>Live rewrite · no restart</span>
                </div>

                {beat === 2 ? (
                  <div className={s.departuresBoard}>
                    {DEPARTURES.map((row) => (
                      <div key={row.task} className={s.departuresRow}>
                        <FlapWord text={row.task} />
                        <FlapWord text={row.status} amber={row.amber} />
                        <span className={s.departuresCol3}>
                          <FlapWord text={row.meta} />
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className={s.appBody}>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>
                      Lisbon this weekend with the crew{" "}
                      <span className={beat >= 0 && time >= 1.2 ? s.liveEmoji : undefined}>🎉</span>{" "}
                      <span className={beat >= 0 && time >= 1.2 ? s.liveEmoji : undefined} style={{ animationDelay: "160ms" }}>
                        🔥
                      </span>{" "}
                      Find us somewhere for six?
                    </div>
                  </div>

                  <div className={s.msgRowAssistant}>
                    {beat === 0 ? (
                      <div className={s.bubbleAssistant}>
                        <div style={{ marginBottom: 4 }}>
                          Found four that sleep six{" "}
                          <span className={time >= 1.2 ? s.liveEmoji : undefined} style={{ animationDelay: "260ms" }}>
                            😎
                          </span>
                        </div>
                        <div style={{ color: "rgba(255,255,255,0.72)", fontSize: 12, lineHeight: 1.5 }}>
                          • Casa Alfama · river terrace · €184
                          <br />• Bairro Loft · three bedrooms · €152
                          <br />• Príncipe Real · big kitchen · €171
                          <br />• LX Rooftop · sunset views · €139
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ fontSize: 12, fontWeight: 540, color: "rgba(255,255,255,0.72)" }}>
                          Found four that sleep six 😎{savedCount > 0 ? ` · ${savedCount} saved` : ""}
                        </div>
                        <div className={s.swipeDeck} onClick={stopClick}>
                          <div
                            key={`back-${backCard.id}`}
                            className={s.swipeCard}
                            style={{
                              transform: "translateX(-10px) rotate(-4deg) scale(0.95)",
                              opacity: 0.72,
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={backCard.img} alt={backCard.name} className={s.swipeCardImg} />
                            <div className={s.swipeCardOverlay}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: "#fff" }}>{backCard.name}</div>
                              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.72)" }}>{backCard.detail}</div>
                            </div>
                          </div>

                          <div
                            key={`front-${frontCard.id}`}
                            className={s.swipeCard}
                            data-front-card={frontCard.id}
                            style={{
                              transform: isFrontSaved ? "translateX(8px) rotate(2.5deg)" : "translateX(0) rotate(0deg)",
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={frontCard.img} alt={frontCard.name} className={s.swipeCardImg} />
                            <div className={s.swipeCardOverlay}>
                              {isFrontSaved ? <span className={s.swipeSavedTag}>♥ Saved</span> : null}
                              <div style={{ fontSize: 14, fontWeight: 700, color: "#fff" }}>{frontCard.name}</div>
                              <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.78)" }}>{frontCard.detail}</div>
                            </div>
                          </div>

                          <div className={s.swipeControls}>
                            <button
                              type="button"
                              aria-label={`Save ${frontCard.name}`}
                              className={`${s.swipeActionBtn} ${s.swipeActionLike}`}
                              onClick={handleSaveCard}
                            >
                              ♥
                            </button>
                            <button
                              type="button"
                              aria-label={`Skip ${frontCard.name}`}
                              className={s.swipeActionBtn}
                              onClick={handleNextCard}
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className={s.appComposer}>
                  <span className={s.composerPlus}>+</span>
                  <span className={s.composerPlaceholder}>Do anything</span>
                  <span className={s.composerSend}>
                    <ArrowUpIcon size={12} />
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className={s.captionBar}>
            {beat === 0 ? (
              <div className={s.caption}>
                Ask for a change. <span className={s.captionAccent}>Live, no restart.</span>
              </div>
            ) : beat === 1 ? (
              <div className={s.caption}>
                Turn chat into UI. <span className={s.captionAccent}>Swipeable cards.</span>
              </div>
            ) : (
              <div className={s.caption}>
                A departures board. <span className={s.captionAccent}>Built right into Stella.</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────────────────
   CHAPTER 6: LIQUID GLASS
   ─────────────────────────────────────────────────────────────────────────── */

export function LiquidGlassScene({ time }: SceneProps) {
  const [modelsOpenManual, setModelsOpenManual] = useState<boolean | null>(null);
  const showFamily = time >= 5.8;

  // Smooth continuous scroll of rich imagery right behind the refracting glass dock
  const scrollOffset = Math.min(460, Math.max(0, (time / 5.8) * 440));
  const autoModelsOpen = time >= 2.8 && time < 5.6;
  const modelsOpen = modelsOpenManual ?? autoModelsOpen;
  const tasksExpanded = time >= 1.5;

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvasFull}>
        {!showFamily ? (
          <div className={s.glassStage}>
            {/* Smoothly gliding vivid photography behind the real Liquid Glass */}
            <div className={s.glassFeedScroll} style={{ transform: `translate3d(0, -${scrollOffset.toFixed(1)}px, 0)` }}>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-neon.webp" alt="Neon reflections in rain" />
              </div>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt="Hot air balloons at sunrise" />
              </div>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-coral.webp" alt="Coral reef with clownfish" />
              </div>
            </div>

            {/* Floating Liquid Glass Models popover */}
            <div
              className={`${s.liquidGlass} ${s.glassModelsPopover}`}
              onClick={stopClick}
              style={{
                opacity: modelsOpen ? 1 : 0,
                transform: modelsOpen ? "translateY(0) scale(1)" : "translateY(-8px) scale(0.96)",
                pointerEvents: modelsOpen ? "auto" : "none",
              }}
            >
              <div className={s.glassPopoverTabs}>
                <div className={s.glassPopoverTab} data-active="1">
                  Assistant
                </div>
                <div className={s.glassPopoverTab} data-active="0">
                  Image
                </div>
              </div>

              <div className={s.glassPopoverRowMuted}>
                <StellaStarIcon size={13} />
                <span>STELLA</span>
              </div>
              <div className={s.glassPopoverRow}>
                <span>DeepSeek V4.1 Flash</span>
              </div>
              <div className={s.glassPopoverRow} style={{ background: "rgba(255,255,255,0.1)" }}>
                <span>GPT-6.1 Terra</span>
                <span style={{ color: "#6eb0ff", fontSize: 11 }}>Active</span>
              </div>
              <div className={s.glassPopoverRowMuted}>
                <ClaudeIcon size={12} />
                <span>CLAUDE CODE</span>
              </div>
              <div className={s.glassPopoverRowMuted}>
                <ChatGPTIcon size={12} />
                <span>CHATGPT</span>
              </div>
              <div className={s.glassPopoverRowMuted}>
                <GeminiIcon size={12} />
                <span>GEMINI</span>
              </div>
            </div>

            {/* Real Dual Glass Above dock + floating Liquid Glass composer */}
            <div className={s.glassDockWrap} onClick={stopClick}>
              <div className={s.glassTopPills}>
                <button
                  type="button"
                  className={`${s.liquidGlass} ${s.glassTasksPill}`}
                  style={{ cursor: "pointer" }}
                  onClick={() => setModelsOpenManual((v) => !(v ?? autoModelsOpen))}
                >
                  <StellaStarIcon size={15} />
                  <span>{tasksExpanded ? "6 tasks running" : "Tasks"}</span>
                </button>

                <div className={`${s.liquidGlass} ${s.glassPlacesCapsule}`}>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>Files</span>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>Apps</span>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>Browser</span>
                </div>
              </div>

              <div className={s.glassComposerRow}>
                <div className={`${s.liquidGlass} ${s.glassPlusOrb}`}>+</div>
                <div className={`${s.liquidGlass} ${s.glassComposerBar}`}>
                  <span>Do anything</span>
                  <span className={s.composerSend}>
                    <ArrowUpIcon size={12} />
                  </span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={s.glassStage}>
            <div className={s.glassFamily}>
              {/* iOS */}
              <div className={s.glassDevicePhone}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-neon.webp" alt="iOS Liquid Glass" className={s.glassDeviceImg} />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt="iOS balloons" className={s.glassDeviceImg} />
                <div className={`${s.liquidGlass} ${s.glassMiniBar}`}>
                  <span>Message Stella</span>
                  <span>iOS</span>
                </div>
              </div>

              {/* Desktop (macOS / Windows / Linux) */}
              <div className={`${s.glassDeviceDesktop} ${s.glassFamilyDesktopHideMobile}`}>
                <div className={s.appHeader}>
                  <div className={s.appHeaderLeft}>
                    <StellaStarIcon size={16} />
                    <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>Desktop</span>
                  </div>
                  <span style={{ fontSize: 11, color: "rgba(255,255,255,0.48)" }}>macOS · Windows · Linux</span>
                </div>
                <div style={{ flex: "1 1 0", padding: 10, display: "flex", flexDirection: "column", gap: 8, position: "relative" }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/landing/showcase/lg-poppies.webp" alt="Poppies field" className={s.glassDeviceImg} />
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/landing/showcase/lg-coral.webp" alt="Coral reef" className={s.glassDeviceImg} />
                  <div className={`${s.liquidGlass} ${s.glassMiniBar}`} style={{ height: 34, left: 18, right: 18, bottom: 16 }}>
                    <span>Do anything</span>
                    <span style={{ color: "#6eb0ff" }}>6 tasks running</span>
                  </div>
                </div>
              </div>

              {/* Android */}
              <div className={s.glassDevicePhone}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt="Android Liquid Glass" className={s.glassDeviceImg} />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-poppies.webp" alt="Android poppies" className={s.glassDeviceImg} />
                <div className={`${s.liquidGlass} ${s.glassMiniBar}`}>
                  <span>Message Stella</span>
                  <span>Android</span>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className={s.captionBarOverlay}>
          {!showFamily ? (
            <div className={s.caption}>
              Real Liquid Glass. <span className={s.captionAccent}>Refracting live content.</span>
            </div>
          ) : (
            <div className={s.caption}>
              Liquid Glass, <span className={s.captionAccent}>everywhere.</span>
            </div>
          )}
        </div>
        <div className={s.platformRow}>
          <span>macOS</span>
          <span>·</span>
          <span>Windows</span>
          <span>·</span>
          <span>Linux</span>
          <span>·</span>
          <span>iOS</span>
          <span>·</span>
          <span>Android</span>
        </div>
      </div>
    </div>
  );
}
