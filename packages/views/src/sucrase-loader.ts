type Sucrase = typeof import("./sucrase-chunk");

let sucrase: Sucrase | null = null;
const load = (): Sucrase => (sucrase ??= require("./sucrase-chunk") as Sucrase);

export const loadSucraseTransform = () => load().transform;
export const loadSucraseParse = () => load().parse;
