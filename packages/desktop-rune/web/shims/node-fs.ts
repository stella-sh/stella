const unavailable = (name: string) => () => { throw new Error(`fs.${name} is not available in the browser`); };
export const existsSync = () => false;
export const mkdirSync = () => undefined;
export const rmSync = () => undefined;
export const readFileSync = unavailable("readFileSync");
export const writeFileSync = unavailable("writeFileSync");
export const statSync = unavailable("statSync");
export const readdirSync = () => [];
export const writeSync = unavailable("writeSync");
export const promises = {
  mkdir: async () => undefined,
  mkdtemp: async () => { throw new Error("fs.mkdtemp is not available in the browser"); },
  readdir: async () => [],
  readFile: async () => { throw new Error("fs.readFile is not available in the browser"); },
  rm: async () => undefined,
  stat: async () => { throw new Error("fs.stat is not available in the browser"); },
  open: async () => { throw new Error("fs.open is not available in the browser"); },
  writeFile: async () => { throw new Error("fs.writeFile is not available in the browser"); },
  copyFile: async () => { throw new Error("fs.copyFile is not available in the browser"); },
};
export const { mkdir, mkdtemp, readdir, readFile, rm, stat, open, writeFile, copyFile } = promises;
export default { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync, readdirSync, writeSync, promises };
