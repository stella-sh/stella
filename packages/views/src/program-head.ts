const FACTORY_PARAMS = [
  "require", "exports", "module", "console", "stella",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "requestAnimationFrame", "cancelAnimationFrame", "__h", "__F", "__hk", "__sv_rows",
].join(", ");

const WEB_GLOBALS = ["fetch", "localStorage", "sessionStorage", "window", "navigator", "alert", "FileReader"];

/** The lines between the view runtime and a view's own code: web globals bound to the runtime's, then the factory call. */
export const PROGRAM_HEAD_TAIL =
  `var ${WEB_GLOBALS.map((name) => `${name} = __sv_main.globals.${name}`).join(", ")};\n` +
  `return await __sv_main(__input(), function (${FACTORY_PARAMS}) {\n`;
