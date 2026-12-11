"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { APP_TIMING } from "@/components/stella-demo/app-timing.generated";

/** The tallest the field grows before it scrolls, as the app's `.composer-input` max-height. */
const FIELD_MAX_PX = 200;

/**
 * The app's composer: a one-line pill while the words fit beside the send button, opening into a rounded
 * box with the button on its own row once they wrap (desktop-ui `use-animated-composer-shell`). The shell's
 * height glides on the chat's own curve (desktop-rune `CHAT_GLIDE`, 0.32 s, no bounce) as it grows or shrinks.
 */
export function useComposerShell(
  field: RefObject<HTMLTextAreaElement | null>,
  form: RefObject<HTMLDivElement | null>,
  shell: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  draft: string,
): boolean {
  const [expanded, setExpanded] = useState(false);
  const fit = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    const height = Math.min(FIELD_MAX_PX, el.scrollHeight);
    el.style.height = `${height}px`;
    el.style.overflowY = el.scrollHeight > FIELD_MAX_PX ? "auto" : "hidden";
    return height;
  };

  useLayoutEffect(() => {
    const el = field.current;
    const box = form.current;
    if (!el || !box) return;
    if (!draft) {
      fit(el);
      setExpanded(false);
      return;
    }
    // Measured as the pill: does the text still fit on the one line beside the button?
    const wasExpanded = box.classList.contains("expanded");
    if (wasExpanded) box.classList.remove("expanded");
    const pill = fit(el);
    if (wasExpanded) box.classList.add("expanded");
    const next = pill > APP_TIMING.composerPillMaxPx;
    if (next !== wasExpanded) {
      if (next) box.classList.add("expanded");
      else box.classList.remove("expanded");
    }
    fit(el);
    setExpanded(next);
  }, [draft, field, form]);

  // The shell follows its content's height on a transition, so growing and shrinking glide.
  useLayoutEffect(() => {
    const outer = shell.current;
    const inner = content.current;
    if (!outer || !inner) return;
    let first = true;
    const apply = () => {
      const height = inner.offsetHeight;
      if (first) {
        outer.style.transition = "none";
        outer.style.height = `${height}px`;
        void outer.offsetHeight;
        outer.style.transition = "";
        first = false;
        return;
      }
      outer.style.height = `${height}px`;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [shell, content]);

  return expanded;
}