"use client";

import { useDeferredValue, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import f from "./how-finder.module.css";

type NicheChip = { slug: string; name: string };

const noSubscription = () => () => {};
const readSearch = () => window.location.search;
const serverSearch = () => "";

export function HowFinder({ total, niches }: { total: number; niches: NicheChip[] }) {
  const search = useSyncExternalStore(noSubscription, readSearch, serverSearch);
  const [typedQuery, setQuery] = useState<string>();
  const [pickedNiche, setNiche] = useState<string | null>();
  const params = new URLSearchParams(search);
  const linkedTopic = params.get("topic");
  const query = typedQuery ?? params.get("q") ?? "";
  const niche = pickedNiche !== undefined ? pickedNiche : linkedTopic && niches.some((n) => n.slug === linkedTopic) ? linkedTopic : null;
  const deferredQuery = useDeferredValue(query);
  const inputId = useId();
  const count = useRef<HTMLSpanElement>(null);
  const filtering = Boolean(query.trim()) || niche !== null;
  const touched = typedQuery !== undefined || pickedNiche !== undefined;

  useEffect(() => {
    const words = deferredQuery.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const group of document.querySelectorAll<HTMLElement>("[data-how-group]")) {
      const inNiche = !niche || group.dataset.howGroup === niche;
      const name = group.dataset.findName ?? "";
      let visible = 0;
      for (const item of group.querySelectorAll<HTMLElement>("[data-find]")) {
        const text = item.dataset.find ?? "";
        const hit = inNiche && words.every((word) => text.includes(word) || name.includes(word));
        item.hidden = !hit;
        if (hit) visible += 1;
      }
      group.hidden = visible === 0;
      shown += visible;
    }
    if (count.current) count.current.textContent = shown === 0 ? "No guide for that yet. Stella can still do it: just ask." : `${shown} ${shown === 1 ? "guide" : "guides"}`;

    if (!touched) return;
    const url = new URL(window.location.href);
    if (deferredQuery.trim()) url.searchParams.set("q", deferredQuery.trim());
    else url.searchParams.delete("q");
    if (niche) url.searchParams.set("topic", niche);
    else url.searchParams.delete("topic");
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  }, [deferredQuery, niche, filtering, touched]);

  const clear = () => {
    setQuery("");
    setNiche(null);
  };

  return (
    <div className={f.finder} role="search">
      <label htmlFor={inputId} className={f.srOnly}>
        Search the guides
      </label>
      <div className={f.field}>
        <svg viewBox="0 0 24 24" aria-hidden="true" className={f.icon}>
          <circle cx="11" cy="11" r="6.5" />
          <path d="M16 16l4.5 4.5" />
        </svg>
        <input
          id={inputId}
          type="search"
          className={f.input}
          placeholder={`Search ${total} guides`}
          value={query}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              setQuery("");
            }
          }}
        />
      </div>

      <div className={f.chips} role="group" aria-label="Categories">
        <button type="button" className={f.chip} aria-pressed={niche === null} onClick={() => setNiche(null)}>
          All
        </button>
        {niches.map((n) => (
          <button
            key={n.slug}
            type="button"
            className={f.chip}
            aria-pressed={niche === n.slug}
            onClick={() => setNiche(niche === n.slug ? null : n.slug)}
          >
            {n.name}
          </button>
        ))}
      </div>

      <p className={f.status} aria-live="polite">
        {filtering ? (
          <>
            <span ref={count} />
            <button type="button" className={f.clear} onClick={clear}>
              Show all
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}
