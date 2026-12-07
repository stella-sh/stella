"use client";

import { Fragment, useId, useState, type MouseEvent, type ReactNode } from "react";
import { useMessages } from "@/i18n/client";
import { fmt, rich } from "@/i18n/format";
import s from "./showcase-scenes.module.css";

export type SceneProps = {
  time: number;
  paused: boolean;
  playing?: boolean;
  reduced: boolean;
  onSeek: (nextTime: number) => void;
};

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

function fileName(c: ReactNode, k: string) {
  return (
    <span key={k} className="ltr">
      {c}
    </span>
  );
}

const MONTHS = ["mar14", "jun7", "oct13", "nov18", "today"] as const;

export function MemoryScene({ time, onSeek }: SceneProps) {
  const m = useMessages("landing").scenes.memory;
  const mock = useMessages("common").mock;
  const beat = time < 3.0 ? 0 : time < 6.0 ? 1 : 2;
  const activeModel = time < 6.2 ? "claude" : time < 8.1 ? "chatgpt" : "gemini";
  const activeMonth = time < 1.6 ? "jun7" : time < 2.8 ? "nov18" : "today";

  const caption = m.captions[beat]!;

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
          <div className={s.memoryRail}>
            <div className={s.memoryMonths}>
              {MONTHS.map((month) => (
                <div
                  key={month}
                  className={s.memoryMonthItem}
                  data-active={activeMonth === month || (beat === 1 && month === "jun7") || (beat === 2 && month === "mar14") ? "1" : "0"}
                >
                  <span className={s.memoryMonthDot} />
                  <span>{m.months[month]}</span>
                </div>
              ))}
            </div>

            <div className={s.memoryRecallCard} data-show={beat >= 1 ? "1" : "0"}>
              <div className={s.memoryRecallMeta}>
                <span>{beat === 1 ? m.recallJun7 : m.recallMar14}</span>
                <span>{m.recallMs}</span>
              </div>
              <div className={s.memoryRecallQuote}>
                {beat === 1 ? m.quoteWine : m.quoteAllergy}
              </div>
            </div>
          </div>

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
                  <div className={s.msgStamp}>{m.stampJun7}</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>{m.userWine}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>{m.savedWine}</div>
                  </div>
                  <div className={s.msgStamp}>{m.stampOct13}</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>{m.userResume}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>{rich(m.doneResume, { file: fileName })}</div>
                  </div>
                  {time >= 1.5 ? (
                    <>
                      <div className={s.msgStamp}>{m.stampNov18}</div>
                      <div className={s.msgRowUser}>
                        <div className={s.bubbleUser}>{m.userDentist}</div>
                      </div>
                      <div className={s.msgRowAssistant}>
                        <div className={s.bubbleAssistant}>{m.movedDentist}</div>
                      </div>
                    </>
                  ) : null}
                </>
              ) : beat === 1 ? (
                <>
                  <div className={s.msgStamp}>{m.stampNov18Short}</div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>{m.movedDentist}</div>
                  </div>
                  <div className={s.msgStamp}>{m.stampToday}</div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>{m.userAskWine}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.modelAttribution}>
                      <ClaudeIcon size={11} />
                      <span>Claude</span>
                    </div>
                    <div className={`${s.bubbleAssistant} ${s.memoryHighlight}`}>
                      {m.answerWine}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>{m.userAskWine}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant}>{m.answerWine}</div>
                  </div>
                  <div className={s.msgRowUser}>
                    <div className={s.bubbleUser}>{m.userAskSam}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.modelAttribution}>
                      <ChatGPTIcon size={11} />
                      <span>ChatGPT</span>
                    </div>
                    <div className={s.bubbleAssistant}>{m.answerSam}</div>
                  </div>
                  {activeModel === "gemini" ? (
                    <>
                      <div className={s.msgRowUser}>
                        <div className={s.bubbleUser}>{m.userVegetarian}</div>
                      </div>
                      <div className={s.msgRowAssistant}>
                        <div className={s.modelAttribution}>
                          <GeminiIcon size={11} />
                          <span>Gemini</span>
                        </div>
                        <div className={`${s.bubbleAssistant} ${s.memoryHighlight}`}>{m.answerVegetarian}</div>
                      </div>
                    </>
                  ) : null}
                </>
              )}
            </div>

            <div className={s.appComposer}>
              <span className={s.composerPlus}>+</span>
              <span className={s.composerPlaceholder}>{mock.doAnything}</span>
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
        <div className={s.captionMeta}>{m.captionMeta}</div>
      </div>
    </div>
  );
}

const WAVE_HEIGHTS = [24, 52, 38, 68, 86, 44, 72, 95, 60, 48, 88, 76, 36, 66, 92, 54, 42, 78, 84, 50, 34, 62, 46, 28];

export function AgentsScene({ time, onSeek }: SceneProps) {
  const m = useMessages("landing").scenes.agents;
  const mock = useMessages("common").mock;
  const showMedia = time >= 5.2;
  const p1 = Math.min(100, Math.round(32 + (time / 4.5) * 68));
  const p2 = Math.min(100, Math.round(24 + (time / 4.8) * 76));
  const p3 = Math.min(100, Math.round(18 + (time / 4.2) * 82));

  const handoffText = m.handoffs[time < 2.2 ? 0 : time < 3.8 ? 1 : 2]!;

  const teaserPct = Math.min(92, Math.max(18, ((time - 5.2) / 5.3) * 86));

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvas}>
        <div className={s.agentsLayout}>
          <div className={`${s.appWindow} ${s.agentsChatHideMobile}`}>
            <div className={s.appHeader}>
              <div className={s.appHeaderLeft}>
                <StellaStarIcon size={17} />
                <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>{m.chatTitle}</span>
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
                  {m.tabAgents}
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
                  {m.tabMedia}
                </button>
              </div>
            </div>

            <div className={s.appBody}>
              <div className={s.msgRowUser}>
                <div className={s.bubbleUser}>
                  {m.userAsk}
                </div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <ClaudeIcon size={11} />
                  <span>Claude</span>
                </div>
                <div className={s.bubbleAssistant}>{m.claudeReply}</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <ChatGPTIcon size={11} />
                  <span>ChatGPT</span>
                </div>
                <div className={s.bubbleAssistant}>{m.chatgptReply}</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.modelAttribution}>
                  <GeminiIcon size={11} />
                  <span>Gemini</span>
                </div>
                <div className={s.bubbleAssistant}>{m.geminiReply}</div>
              </div>
              <div className={s.msgRowAssistant}>
                <div className={s.bubbleAssistant}>
                  {showMedia ? m.mediaDone : m.running}
                </div>
              </div>
            </div>

            <div className={s.appComposer}>
              <span className={s.composerPlus}>+</span>
              <span className={s.composerPlaceholder}>{mock.doAnything}</span>
              <span className={s.composerSend}>
                <ArrowUpIcon size={12} />
              </span>
            </div>
          </div>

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
                        <div className={s.agentCardTitle}>{m.posterTitle}</div>
                        <div className={s.agentCardModel}>Gemini</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p1 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p1 >= 100 ? m.posterDone : time > 2.2 ? m.posterMid : m.posterStart}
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
                        <div className={s.agentCardTitle}>{m.bookingTitle}</div>
                        <div className={s.agentCardModel}>Claude</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p2 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p2 >= 100 ? m.bookingDone : time > 2.0 ? m.bookingMid : m.bookingStart}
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
                        <div className={s.agentCardTitle}>{m.itineraryTitle}</div>
                        <div className={s.agentCardModel}>ChatGPT</div>
                      </div>
                    </div>
                    <div className={`${s.agentCardStatus} ${p3 >= 100 ? s.agentCardStatusDone : ""}`}>
                      {p3 >= 100 ? m.itineraryDone : time > 2.8 ? m.itineraryMid : m.itineraryStart}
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
                    <img src="/landing/showcase/lisbon-tram.webp" alt={m.posterAlt} className={s.mediaCardImg} />
                    <div className={s.mediaCardScrim} />
                    <div className={s.mediaCardFooter}>
                      <span className={s.mediaCardName}>poster.png</span>
                      <span className={s.mediaCardKind}>{m.kindImage}</span>
                    </div>
                  </div>

                  <div className={s.mediaCard}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src="/landing/showcase/lisbon-tram.webp"
                      alt={m.teaserAlt}
                      className={`${s.mediaCardImg} ${s.mediaCardImgPan}`}
                    />
                    <div className={s.mediaCardScrim} />
                    <div className={s.teaserScrubber}>
                      <div className={s.teaserScrubberFill} style={{ width: `${teaserPct}%` }} />
                    </div>
                    <div className={s.mediaCardFooter}>
                      <span className={s.mediaCardName}>teaser.mp4</span>
                      <span className={s.mediaCardKind}>{m.kindVideo}</span>
                    </div>
                  </div>

                  <div className={`${s.mediaCard} ${s.soundtrackCard}`}>
                    <div className={s.soundtrackHeader}>
                      <span className={s.soundtrackTitle}>{m.soundtrackTitle}</span>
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
                      <span className={s.mediaCardName}>{m.soundtrackName}</span>
                      <span className={s.mediaCardKind}>{m.kindMusic}</span>
                    </div>
                  </div>
                </div>

                <div className={s.zeroBar}>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>{m.zeroApiKeys}</span>
                  </div>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>{m.zeroSignUps}</span>
                  </div>
                  <div className={s.zeroCell}>
                    <span className={s.zeroNum}>0</span>
                    <span className={s.zeroLabel}>{m.zeroBills}</span>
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
            {m.captionAgentsLead} <span className={s.captionAccent}>{m.captionAgentsAccent}</span>
          </div>
        ) : (
          <div className={s.caption}>
            {m.captionMediaLead} <span className={s.captionAccent}>{m.captionMediaAccent}</span>
          </div>
        )}
        <div className={s.captionMeta}>{m.captionMeta}</div>
      </div>
    </div>
  );
}

const TRIP_FILES = [
  { name: "poster.png", size: "2.4 MB", tag: "IMG", color: "#3b82f6" },
  { name: "teaser.mp4", size: "8.1 MB", tag: "VID", color: "#8b5cf6" },
  { name: "soundtrack.mp3", size: "3.2 MB", tag: "AUD", color: "#ec4899" },
  { name: "itinerary.pdf", size: "126 KB", tag: "PDF", color: "#ea580c" },
  { name: "booking-SB-4417.pdf", size: "89 KB", tag: "PDF", color: "#16a34a" },
];

export function ComputerScene({ time }: SceneProps) {
  const m = useMessages("landing").scenes.computer;
  const mock = useMessages("common").mock;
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
            <div className={`${s.appWindow} ${s.computerChatHideMobile}`}>
              <div className={s.appHeader}>
                <div className={s.appHeaderLeft}>
                  <StellaStarIcon size={17} />
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.88)" }}>Stella</span>
                </div>
              </div>
              <div className={s.appBody}>
                <div className={s.msgRowUser}>
                  <div className={s.bubbleUser}>{m.userAsk}</div>
                </div>
                <div className={s.msgRowAssistant}>
                  <div className={s.bubbleAssistant}>{m.mediaDone}</div>
                </div>
                <div className={s.msgRowAssistant}>
                  <div className={s.bubbleAssistant}>
                    {beat === 0 ? (booked ? m.booking : rich(m.opening, { url: fileName })) : m.booked}
                  </div>
                </div>
              </div>
              <div className={s.appComposer}>
                <span className={s.composerPlus}>+</span>
                <span className={s.composerPlaceholder}>{mock.doAnything}</span>
                <span className={s.composerSend}>
                  <ArrowUpIcon size={12} />
                </span>
              </div>
            </div>

            {beat === 0 ? (
              <div className={s.browserWindow}>
                <div className={s.browserChrome}>
                  <div className={s.windowDots}>
                    <span className={s.windowDot} style={{ background: "#ff5f57" }} />
                    <span className={s.windowDot} style={{ background: "#febc2e" }} />
                    <span className={s.windowDot} style={{ background: "#28c840" }} />
                  </div>
                  <div className={`${s.browserUrl} ltr`}>staybook.com/lisbon/casa-alfama</div>
                </div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/casa-alfama.webp" alt={m.heroAlt} className={s.browserHero} />
                <div className={s.browserBody}>
                  <div>
                    <div className={s.browserTitle}>Casa Alfama</div>
                    <div className={s.browserSub}>{m.stayDetails}</div>
                  </div>
                  <div>
                    <div className={s.browserFieldLabel}>{m.dates}</div>
                    <div className={s.dateRow}>
                      <div className={s.dateChip} data-selected="0">{m.dateFri}</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>{m.dateSat}</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>{m.dateSun}</div>
                      <div className={s.dateChip} data-selected={datesPicked ? "1" : "0"}>{m.dateMon}</div>
                    </div>
                  </div>
                  <div className={s.browserBottom}>
                    <div className={s.guestsControl}>
                      <span>{fmt(m.guests, { count: guestsCount })}</span>
                      <span className={s.guestsPlus}>+</span>
                    </div>
                    <div className={s.reserveBtn} data-booked={booked ? "1" : "0"}>
                      {booked ? m.reserved : m.reserve}
                    </div>
                  </div>
                </div>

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
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>{m.folder}</span>
                  </div>
                  <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.42)" }}>{fmt(m.items, { count: visibleFiles })}</span>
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
                          <span className="ltr">{file.name}</span>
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
                  {m.sentToPhone}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className={s.cloudTriad}>
            <div className={s.laptopShell}>
              <div className={s.laptopScreen}>
                <span className={s.laptopAsleepText}>{m.asleep}</span>
              </div>
              <div className={s.laptopBase} />
              <span className={s.deviceSubLabel}>{m.yourComputer}</span>
            </div>

            <div className={s.cloudNode}>
              <div className={s.cloudOrb}>
                <CloudIcon size={30} />
              </div>
              <span className={s.deviceSubLabel}>{m.cloud}</span>
              <div className={s.cloudStatus} data-done={cloudDone ? "1" : "0"}>
                {cloudDone ? m.cloudDone : fmt(m.cloudRendering, { percent: cloudPct })}
              </div>
            </div>

            <div className={s.miniPhone}>
              <div className={s.miniPhoneIsland} />
              <div className={s.miniPhoneDate}>{m.phoneDate}</div>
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
                  <span style={{ fontSize: 10, color: "#6b7280", fontWeight: 500 }}>{m.now}</span>
                </div>
                <div className={s.phoneNotifBody}>
                  {m.notification}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className={s.captionBar}>
        {beat < 2 ? (
          <div className={s.caption}>
            {m.captionBrowserLead} <span className={s.captionAccent}>{m.captionBrowserAccent}</span>
          </div>
        ) : (
          <div className={s.caption}>
            {m.captionCloudLead} <span className={s.captionAccent}>{m.captionCloudAccent}</span>
          </div>
        )}
      </div>
    </div>
  );
}

const KB_ROW1 = ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"];
const KB_ROW2 = ["a", "s", "d", "f", "g", "h", "j", "k", "l"];
const KB_ROW3 = ["z", "x", "c", "v", "b", "n", "m"];

export function DevicesScene({ time }: SceneProps) {
  const m = useMessages("landing").scenes.devices;
  const mock = useMessages("common").mock;
  const ESSAY_PROMPT = m.essayPrompt;
  const beat = time < 3.6 ? 0 : time < 7.2 ? 1 : 2;

  const sentOnPhone = time >= 2.1;
  const typedLen = sentOnPhone ? 0 : Math.min(ESSAY_PROMPT.length, Math.max(12, Math.floor((time / 2.0) * ESSAY_PROMPT.length)));
  const typedText = sentOnPhone ? "" : ESSAY_PROMPT.slice(0, typedLen);
  const activeKey = sentOnPhone ? "" : (ESSAY_PROMPT[Math.max(0, typedLen - 1)] ?? "").toLowerCase();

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
                <div className={s.iphoneBubbleUser}>{m.userLibrary}</div>
                <div className={s.iphoneBubbleStella}>{m.libraryHours}</div>
                {sentOnPhone ? (
                  <>
                    <div className={s.iphoneBubbleUser}>{ESSAY_PROMPT}</div>
                    <div className={s.iphoneBubbleStella}>{m.onIt}</div>
                  </>
                ) : null}
              </div>

              <div className={s.iphoneComposer}>
                <span className={s.composerPlus}>+</span>
                <span className={`${s.iphoneComposerText} ${sentOnPhone ? s.iphoneComposerMuted : ""}`}>
                  {sentOnPhone ? mock.messageStella : typedText}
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
                    {m.keySpace}
                  </span>
                  <span className={`${s.kbKey} ${s.kbKeyReturn}`}>{m.keyReturn}</span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={s.handoffGrid}>
            <div className={`${s.machineCard} ${onMac ? s.machineCardHideMobile : ""}`}>
              <div className={s.machineScreen} data-active={!onMac ? "1" : "0"} data-dim={onMac ? "1" : "0"}>
                <div className={s.machineTopBar}>
                  <span>{m.pcBar}</span>
                  <span style={{ color: !onMac ? "#f59e0b" : "rgba(255,255,255,0.4)" }}>
                    {time < 4.5 ? m.searching : m.notOnPc}
                  </span>
                </div>
                <div className={s.machineBody}>
                  <div className={s.pcNotice}>
                    <div className={s.pcNoticeTitle}>{m.checkedFolders}</div>
                    <div className={s.pcNoticeSub}>{rich(m.notFound, { file: fileName })}</div>
                  </div>
                  <div className={s.msgRowAssistant}>
                    <div className={s.bubbleAssistant} style={{ maxWidth: "100%", fontSize: 12 }}>
                      {time < 4.9 ? m.checkingMac : m.movingTask}
                    </div>
                  </div>
                </div>
              </div>
              <span className={s.deviceSubLabel} style={{ textAlign: "center" }}>
                Windows PC
              </span>
            </div>

            <div className={`${s.machineCard} ${!onMac ? s.machineCardHideMobile : ""}`}>
              <div className={s.machineScreen} data-active={onMac ? "1" : "0"} data-dim={!onMac ? "1" : "0"}>
                <div className={s.machineTopBar}>
                  <span>{m.macBar}</span>
                  <span style={{ color: submitted ? "#4ade80" : onMac ? "#60a5fa" : "rgba(255,255,255,0.35)" }}>
                    {submitted ? m.submittedCheck : onMac ? m.uploading : m.standingBy}
                  </span>
                </div>
                <div className={s.machineBody}>
                  <div className={s.portalCard}>
                    <div>
                      <div style={{ fontSize: 10, fontWeight: 620, color: "#64748b", marginBottom: 2 }}>{m.course}</div>
                      <div className={s.portalTitle}>{m.assignment}</div>
                    </div>
                    <div className={s.portalFileBox}>
                      <span>{onMac ? <span className="ltr">History Essay - FINAL.docx</span> : m.dropFile}</span>
                      <span style={{ color: "#64748b", fontWeight: 500 }}>{onMac ? "418 KB" : ""}</span>
                    </div>
                    <div className={s.portalFooter}>
                      <span className={s.portalSubmitted}>
                        {submitted ? m.submittedAt : m.due}
                      </span>
                      <span className={s.portalSubmitBtn} data-done={submitted ? "1" : "0"}>
                        {submitted ? m.submitted : m.submit}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
              <span className={s.deviceSubLabel} style={{ textAlign: "center" }}>
                MacBook Pro
              </span>
            </div>

            <div
              className={s.teleportPill}
              style={{
                left: moving ? "50%" : onMac ? "68%" : "28%",
                transform: `translate(-50%, -50%) scale(${moving ? 1.04 : 0.94})`,
                opacity: moving ? 1 : 0,
              }}
            >
              <StellaStarIcon size={15} />
              <span>{m.movingPill}</span>
            </div>
          </div>
        )}
      </div>

      <div className={s.captionBar}>
        {beat === 0 ? (
          <div className={s.caption}>
            {m.captionPhoneLead} <span className={s.captionAccent}>{m.captionPhoneAccent}</span>
          </div>
        ) : beat === 1 ? (
          <div className={s.caption}>
            {m.captionWrongLead} <span className={s.captionAccent}>{m.captionWrongAccent}</span>
          </div>
        ) : (
          <div className={s.caption}>
            {m.captionMacLead} <span className={s.captionAccent}>{m.captionMacAccent}</span>
          </div>
        )}
      </div>
    </div>
  );
}


const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Scripts whose letters join; split into tiles they would fall apart, so they get one tile per word. */
const JOINED_SCRIPT = /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff]/;

/** One flap tile per visible character (a Hindi or Thai syllable stays whole; Arabic goes word by word). */
function FlapWord({ text, amber = false }: { text: string; amber?: boolean }) {
  const tiles = JOINED_SCRIPT.test(text)
    ? text.split(/(\s+)/).filter(Boolean).map((part) => (/^\s+$/.test(part) ? " " : part))
    : Array.from(graphemes.segment(text), (part) => part.segment);
  return (
    <span className={s.flapGroup}>
      {tiles.map((ch, idx) => (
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
  detail: "casaAlfama" | "bairroLoft" | "principeReal" | "lxRooftop";
  img: string;
};

const STAY_CARDS: readonly StayCard[] = [
  { id: "casa-alfama", name: "Casa Alfama", detail: "casaAlfama", img: "/landing/showcase/casa-alfama.webp" },
  { id: "bairro-loft", name: "Bairro Loft", detail: "bairroLoft", img: "/landing/showcase/lisbon-tram.webp" },
  { id: "principe-real", name: "Príncipe Real", detail: "principeReal", img: "/landing/showcase/casa-alfama.webp" },
  { id: "lx-rooftop", name: "LX Rooftop", detail: "lxRooftop", img: "/landing/showcase/lisbon-tram.webp" },
];

export function ChangesScene({ time }: SceneProps) {
  const m = useMessages("landing").scenes.changes;
  const mock = useMessages("common").mock;
  const [cardIndex, setCardIndex] = useState(0);
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const [hasSwiped, setHasSwiped] = useState(false);
  const beat = time < 2.6 ? 0 : time < 5.6 ? 1 : time < 8.4 ? 2 : 3;

  const blurring =
    (time > 2.45 && time < 2.78) ||
    (time > 5.45 && time < 5.78) ||
    (time > 8.25 && time < 8.58);

  const promptText = m.prompts[beat]!;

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
            <img src="/landing/showcase/tiny-planet.webp" alt={m.planetAlt} className={s.planetImg} />

            <div className={`${s.planetCallout} ${s.planetCalloutTL}`}>
              {m.calloutSaved}
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutTR}`}>
              {m.calloutFare}
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutBL}`}>
              {m.calloutTable}
            </div>
            <div className={`${s.planetCallout} ${s.planetCalloutBR}`}>
              {m.calloutRender}
            </div>
          </div>

          <div className={s.captionBarOverlay}>
            <div className={s.caption}>
              {m.captionPlanetLead} <span className={s.captionAccent}>{m.captionPlanetAccent}</span>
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
                  <span style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)" }}>{m.liveRewrite}</span>
                </div>

                {beat === 2 ? (
                  <div className={s.departuresBoard}>
                    {m.departures.map((row, i) => (
                      <div key={i} className={s.departuresRow}>
                        <FlapWord text={row.task} />
                        <FlapWord text={row.status} amber />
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
                      {rich(m.userAsk, {
                        party: (_, k) => (
                          <span key={k} className={beat >= 0 && time >= 1.2 ? s.liveEmoji : undefined}>
                            🎉
                          </span>
                        ),
                        fire: (_, k) => (
                          <span key={k} className={beat >= 0 && time >= 1.2 ? s.liveEmoji : undefined} style={{ animationDelay: "160ms" }}>
                            🔥
                          </span>
                        ),
                      })}
                    </div>
                  </div>

                  <div className={s.msgRowAssistant}>
                    {beat === 0 ? (
                      <div className={s.bubbleAssistant}>
                        <div style={{ marginBottom: 4 }}>
                          {rich(m.foundFour, {
                            cool: (_, k) => (
                              <span key={k} className={time >= 1.2 ? s.liveEmoji : undefined} style={{ animationDelay: "260ms" }}>
                                😎
                              </span>
                            ),
                          })}
                        </div>
                        <div style={{ color: "rgba(255,255,255,0.72)", fontSize: 12, lineHeight: 1.5 }}>
                          {m.stayList.map((line, i) => (
                            <Fragment key={i}>
                              {i > 0 ? <br /> : null}• {line}
                            </Fragment>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ fontSize: 12, fontWeight: 540, color: "rgba(255,255,255,0.72)" }}>
                          {m.foundFourShort}
                          {savedCount > 0 ? ` · ${fmt(m.savedCount, { count: savedCount })}` : ""}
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
                              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.72)" }}>{m.stays[backCard.detail]}</div>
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
                              {isFrontSaved ? <span className={s.swipeSavedTag}>{m.savedTag}</span> : null}
                              <div style={{ fontSize: 14, fontWeight: 700, color: "#fff" }}>{frontCard.name}</div>
                              <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.78)" }}>{m.stays[frontCard.detail]}</div>
                            </div>
                          </div>

                          <div className={s.swipeControls}>
                            <button
                              type="button"
                              aria-label={fmt(m.saveStay, { name: frontCard.name })}
                              className={`${s.swipeActionBtn} ${s.swipeActionLike}`}
                              onClick={handleSaveCard}
                            >
                              ♥
                            </button>
                            <button
                              type="button"
                              aria-label={fmt(m.skipStay, { name: frontCard.name })}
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
                  <span className={s.composerPlaceholder}>{mock.doAnything}</span>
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
                {m.captionChangeLead} <span className={s.captionAccent}>{m.captionChangeAccent}</span>
              </div>
            ) : beat === 1 ? (
              <div className={s.caption}>
                {m.captionCardsLead} <span className={s.captionAccent}>{m.captionCardsAccent}</span>
              </div>
            ) : (
              <div className={s.caption}>
                {m.captionBoardLead} <span className={s.captionAccent}>{m.captionBoardAccent}</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}


export function LiquidGlassScene({ time }: SceneProps) {
  const m = useMessages("landing").scenes.glass;
  const mock = useMessages("common").mock;
  const [modelsOpenManual, setModelsOpenManual] = useState<boolean | null>(null);
  const showFamily = time >= 5.8;

  const scrollOffset = Math.min(460, Math.max(0, (time / 5.8) * 440));
  const autoModelsOpen = time >= 2.8 && time < 5.6;
  const modelsOpen = modelsOpenManual ?? autoModelsOpen;
  const tasksExpanded = time >= 1.5;

  return (
    <div className={s.scene}>
      <div className={s.sceneCanvasFull}>
        {!showFamily ? (
          <div className={s.glassStage}>
            <div className={s.glassFeedScroll} style={{ transform: `translate3d(0, -${scrollOffset.toFixed(1)}px, 0)` }}>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-neon.webp" alt={m.neonAlt} />
              </div>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt={m.balloonsAlt} />
              </div>
              <div className={s.glassPhotoCard}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-coral.webp" alt={m.coralAlt} />
              </div>
            </div>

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
                  {m.tabAssistant}
                </div>
                <div className={s.glassPopoverTab} data-active="0">
                  {m.tabImage}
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
                <span style={{ color: "#6eb0ff", fontSize: 11 }}>{m.active}</span>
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

            <div className={s.glassDockWrap} onClick={stopClick}>
              <div className={s.glassTopPills}>
                <button
                  type="button"
                  className={`${s.liquidGlass} ${s.glassTasksPill}`}
                  style={{ cursor: "pointer" }}
                  onClick={() => setModelsOpenManual((v) => !(v ?? autoModelsOpen))}
                >
                  <StellaStarIcon size={15} />
                  <span>{tasksExpanded ? fmt(m.tasksRunning, { count: 6 }) : m.tasks}</span>
                </button>

                <div className={`${s.liquidGlass} ${s.glassPlacesCapsule}`}>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>{m.files}</span>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>{m.apps}</span>
                  <span style={{ fontSize: 11.5, fontWeight: 540 }}>{m.browser}</span>
                </div>
              </div>

              <div className={s.glassComposerRow}>
                <div className={`${s.liquidGlass} ${s.glassPlusOrb}`}>+</div>
                <div className={`${s.liquidGlass} ${s.glassComposerBar}`}>
                  <span>{mock.doAnything}</span>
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
              <div className={s.glassDevicePhone}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-neon.webp" alt={m.iosAlt} className={s.glassDeviceImg} />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt={m.iosBalloonsAlt} className={s.glassDeviceImg} />
                <div className={`${s.liquidGlass} ${s.glassMiniBar}`}>
                  <span>{mock.messageStella}</span>
                  <span>iOS</span>
                </div>
              </div>

              <div className={`${s.glassDeviceDesktop} ${s.glassFamilyDesktopHideMobile}`}>
                <div className={s.appHeader}>
                  <div className={s.appHeaderLeft}>
                    <StellaStarIcon size={16} />
                    <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>{m.desktop}</span>
                  </div>
                  <span style={{ fontSize: 11, color: "rgba(255,255,255,0.48)" }}>macOS · Windows · Linux</span>
                </div>
                <div style={{ flex: "1 1 0", padding: 10, display: "flex", flexDirection: "column", gap: 8, position: "relative" }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/landing/showcase/lg-poppies.webp" alt={m.poppiesAlt} className={s.glassDeviceImg} />
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/landing/showcase/lg-coral.webp" alt={m.coralShortAlt} className={s.glassDeviceImg} />
                  <div className={`${s.liquidGlass} ${s.glassMiniBar}`} style={{ height: 34, left: 18, right: 18, bottom: 16 }}>
                    <span>{mock.doAnything}</span>
                    <span style={{ color: "#6eb0ff" }}>{fmt(m.tasksRunning, { count: 6 })}</span>
                  </div>
                </div>
              </div>

              <div className={s.glassDevicePhone}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-balloons.webp" alt={m.androidAlt} className={s.glassDeviceImg} />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/landing/showcase/lg-poppies.webp" alt={m.androidPoppiesAlt} className={s.glassDeviceImg} />
                <div className={`${s.liquidGlass} ${s.glassMiniBar}`}>
                  <span>{mock.messageStella}</span>
                  <span>Android</span>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className={s.captionBarOverlay}>
          {!showFamily ? (
            <div className={s.caption}>
              {m.captionRealLead} <span className={s.captionAccent}>{m.captionRealAccent}</span>
            </div>
          ) : (
            <div className={s.caption}>
              {rich(m.captionEverywhere, { accent: (c, k) => <span key={k} className={s.captionAccent}>{c}</span> })}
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
