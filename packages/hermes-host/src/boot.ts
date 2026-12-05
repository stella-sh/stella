import { builtinModules, installHostGlobals, setDynamicImport } from "./install";

installHostGlobals();
Object.assign(globalThis, { __stellaBuiltins: builtinModules, __stellaSetDynamicImport: setDynamicImport });
