import { parse, transform } from "./sucrase-chunk";

export const loadSucraseTransform = () => transform;
export const loadSucraseParse = () => parse;
