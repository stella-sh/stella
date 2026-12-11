"use client";

import { useLayoutEffect, useRef } from "react";
import { APP_TIMING } from "@/components/stella-demo/app-timing.generated";

const FIELD_MAX_PX = 200;

export function useComposerShell(draft: string) {
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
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
    const outer = shell.current;
    if (!el || !box || !outer) return;
    const shape = (expanded: boolean) => {
      box.classList.toggle("expanded", expanded);
      outer.toggleAttribute("data-expanded", expanded);
    };
    if (!draft) {
      shape(false);
      fit(el);
      return;
    }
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
    shape(next);
  }, [draft]);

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
  }, []);

  return { field, form, shell, content };
}