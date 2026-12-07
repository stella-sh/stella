"use client";

import { useRef } from "react";
import { useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import { DesignPlayer } from "./design-player";
import { useInViewOnce } from "./motion";
import { ProductShowcase } from "./product-showcase";
import w from "./showcase.module.css";

export function Showcase() {
  const titleRef = useRef<HTMLHeadingElement>(null);
  useInViewOnce(titleRef, 0.4);
  const m = useMessages("landing").showcase;
  return (
    <section className={w.show} data-tone="dark" data-bg="#060609" aria-labelledby="rewrite-title">
      <ProductShowcase />
      <h2 ref={titleRef} id="rewrite-title" className={w.title}>
        {rich(m.designTitle, { span: (c, k) => <span key={k}>{c}</span> })}
      </h2>
      <DesignPlayer />
    </section>
  );
}
