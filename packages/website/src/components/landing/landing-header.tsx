"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { SiteHeaderAccount } from "@/components/auth/site-header-account";
import { StellaMark } from "@/components/stella-mark";
import h from "./landing-header.module.css";

const LINKS = [
  { href: "/learn-more", label: "Learn" },
  { href: "/pricing", label: "Pricing" },
  { href: "/crew", label: "Crew" },
] as const;

/** Phones: the primary links live behind a menu button; closes on Escape, outside tap and navigation. */
function MobileMenu() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [openedAt, setOpenedAt] = useState(pathname);

  if (open && openedAt !== pathname) setOpen(false);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    const onResize = () => {
      if (window.innerWidth > 700) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className={h.menuWrap}>
      <button
        ref={buttonRef}
        type="button"
        className={h.menuButton}
        aria-expanded={open}
        aria-controls="site-menu"
        aria-label={open ? "Close menu" : "Menu"}
        onClick={() => {
          setOpenedAt(pathname);
          setOpen((v) => !v);
        }}
      >
        <span aria-hidden="true" data-open={open ? "1" : "0"} />
      </button>
      <nav id="site-menu" className={h.menu} data-open={open ? "1" : "0"} aria-label="Menu" hidden={!open}>
        {LINKS.map((link) => (
          <Link key={link.href} href={link.href} onClick={() => setOpen(false)}>
            {link.label}
          </Link>
        ))}
        <Link href="/download" onClick={() => setOpen(false)}>
          Download
        </Link>
      </nav>
    </div>
  );
}

export function LandingHeader({ getHref = "#get" }: { getHref?: string }) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const header = ref.current;
    if (!header) return;
    let sections: HTMLElement[] = [];
    let bounds: { el: HTMLElement; top: number; bottom: number; follow: boolean }[] = [];
    let frame = 0;
    const root = document.querySelector<HTMLElement>("[data-landing-root]");

    const measure = () => {
      const sy = window.scrollY;
      bounds = sections.map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          el,
          top: rect.top + sy,
          bottom: rect.bottom + sy,
          follow: el.hasAttribute("data-tone-follow"),
        };
      });
    };

    const collect = () => {
      sections = Array.from(document.querySelectorAll<HTMLElement>("main [data-tone], footer[data-tone]"));
      measure();
    };

    const update = () => {
      frame = 0;
      const sy = window.scrollY;
      const probe = sy + 32;
      let tone = "light";
      for (const s of bounds) {
        if (s.top <= probe && s.bottom > probe) {
          tone = (s.follow ? root?.dataset.scene : null) || s.el.dataset.tone || "light";
          break;
        }
      }
      if (header.dataset.tone !== tone) header.dataset.tone = tone;
      const scrolled = sy > 40 ? "1" : "0";
      if (header.dataset.scrolled !== scrolled) header.dataset.scrolled = scrolled;
    };

    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    const onResize = () => {
      measure();
      onScroll();
    };

    collect();
    update();
    const ro = new ResizeObserver(onResize);
    if (document.body) ro.observe(document.body);
    const mo = new MutationObserver(onScroll);
    for (const section of sections) {
      mo.observe(section, { attributes: true, attributeFilter: ["data-tone"] });
    }
    if (root) mo.observe(root, { attributes: true, attributeFilter: ["data-scene"] });
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <header ref={ref} className={h.header} data-tone="light">
      <Link href="/" className={h.brand} aria-label="Stella home">
        <span className={h.mark}>
          <StellaMark size={30} />
        </span>
        <span className={h.word}>Stella</span>
      </Link>
      <nav className={h.nav} aria-label="Primary">
        {LINKS.map((link) => (
          <Link key={link.href} href={link.href}>
            {link.label}
          </Link>
        ))}
        <span className={h.account}>
          <SiteHeaderAccount />
        </span>
        <a href={getHref} className={h.get}>
          Get Stella
        </a>
        <MobileMenu />
      </nav>
    </header>
  );
}
