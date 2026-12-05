export const TRANSPARENT_SOURCE = /[/\\]host[/\\](dom[/\\]|kernel[/\\]|services[/\\](ui-scope|desktop-api)\.|platform[/\\]ui-events\.)|[/\\]main[/\\]api[/\\]define\./;
export const NATIVE_FRAME = /\(native|at native|\[native code\]/;
export const TRANSPARENT_FRAME = new RegExp(`${TRANSPARENT_SOURCE.source}|${NATIVE_FRAME.source}`);
