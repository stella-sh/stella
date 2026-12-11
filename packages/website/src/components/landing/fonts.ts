import { Doto, Fraunces, Pixelify_Sans } from "next/font/google";

export const doto = Doto({
  variable: "--l-doto",
  subsets: ["latin"],
  display: "swap",
  preload: false,
});

export const pixelify = Pixelify_Sans({
  variable: "--l-pixel",
  subsets: ["latin"],
  display: "swap",
  preload: false,
});

export const fraunces = Fraunces({
  variable: "--l-serif",
  subsets: ["latin"],
  axes: ["opsz", "SOFT"],
  display: "swap",
  preload: false,
});

export const landingFontVars = [doto.variable, pixelify.variable, fraunces.variable].join(" ");
