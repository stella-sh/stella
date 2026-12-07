"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { COPY_PROMPT_LABELS, type CopyPromptLabels } from "@/components/copy-prompt-labels";

async function copyText(text: string) {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(textarea);
  if (!ok) throw new Error("Copy failed");
}

export function CopyPromptButton({
  text,
  className,
  what = "prompt",
  labels = COPY_PROMPT_LABELS,
}: {
  text: string;
  className?: string;
  /** What is being copied, for screen readers: "prompt" or "command". */
  what?: "prompt" | "command";
  /** Translated words for the prompt button (commands keep English). */
  labels?: CopyPromptLabels;
}) {
  const command = what === "command";
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    try {
      await copyText(text);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <span className="copy-prompt">
      <button
        type="button"
        className={className}
        onClick={handleCopy}
        aria-label={command ? (copied ? "Command copied" : "Copy command") : copied ? labels.promptCopied : labels.copyPrompt}
      >
        {copied ? (
          <Check size={14} strokeWidth={2.4} aria-hidden="true" />
        ) : (
          <Copy size={14} strokeWidth={2.2} aria-hidden="true" />
        )}
        <span>{copied ? labels.copied : labels.copy}</span>
      </button>
      <span className="visually-hidden" aria-live="polite">
        {copied ? (command ? "Command copied to clipboard" : labels.promptCopiedLive) : ""}
      </span>
    </span>
  );
}
