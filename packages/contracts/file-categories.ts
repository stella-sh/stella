/**
 * What kind of file something is, for the Files pages (desktop, web and phone).
 *
 * Files lists every file Stella made or keeps, but the list you land on shows
 * only the ones a person opens: pictures, video, audio, documents (PDF, Office,
 * Markdown, plain notes, spreadsheets) and pages. Code, data dumps, logs,
 * archives, programs and anything we can't name stay out of that list; they are
 * still under their Code / Other filter, inside their folder, and in search.
 * Nothing here hides a file from the Drive itself or from the agents' drive tool.
 *
 * The split is an allow-list: a file is everyday only when its name or content
 * type says it is one of the everyday kinds, so a new archive or binary format
 * never lands in the list by default.
 *
 * 3D models are everyday too, though they sit under Other (there is no 3D filter).
 *
 * Plain text (`.txt`) is a document, except when it is machine output: a name
 * that says log/stdout/stderr/trace/dump/crash, or a `.txt` sitting in a folder
 * with code, logs or programs (a proof folder's `launch.txt` beside its `.log`).
 */

export type FileCategory = "images" | "videos" | "audio" | "documents" | "pages" | "code" | "other";

/** The filter tabs' order (the phone adds its own "views" in front). */
export const FILE_CATEGORIES: readonly FileCategory[] = ["images", "videos", "audio", "documents", "pages", "code", "other"];

/** Finer than the category: what decides it, and what counts as machine output. */
type FileNature = "image" | "video" | "audio" | "document" | "text" | "page" | "model" | "code" | "data" | "log" | "archive" | "program";

const NATURES: Record<string, FileNature> = {};
const natures = (nature: FileNature, list: string) => {
  for (const extension of list.split(/\s+/u)) if (extension) NATURES[extension] = nature;
};
natures("image", "png jpg jpeg jfif gif webp heic heif svg bmp tif tiff avif ico dng raw cr2 nef arw psd");
natures("video", "mp4 mov m4v webm mkv avi wmv mpg mpeg 3gp");
natures("audio", "mp3 wav m4a aac flac ogg oga opus aiff aif wma mid midi");
natures("document", "pdf doc docx dotx xls xlsx xlsm ppt pptx key pages numbers odt ods odp rtf epub md markdown mdx csv tsv ics vcf eml");
natures("text", "txt text");
natures("page", "html htm");
natures("model", "glb gltf usdz fbx stl 3mf obj");
natures(
  "code",
  "js mjs cjs ts tsx mts cts jsx py pyi rb go rs java kt kts scala groovy clj cljs swift c h cc cpp cxx hh hpp m mm cs fs vb php pl lua dart r jl zig nim ex exs erl hs ml elm vue svelte astro css scss sass less sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto wgsl glsl hlsl metal ipynb patch diff makefile mk cmake gradle dockerfile",
);
natures("data", "json jsonl ndjson json5 geojson yaml yml toml ini cfg conf env properties xml plist lock map parquet arrow avro feather sqlite sqlite3 db pb npy npz pkl pickle h5 hdf5 safetensors gguf onnx pt ckpt bin dat");
natures("log", "log out err trace");
natures("archive", "zip tgz gz tar bz2 tbz xz txz zst 7z rar lz lz4 cab dmg iso img jar war apk aab ipa xpi crx vsix deb rpm pkg msi msix appimage snap whl gem nupkg");
natures("program", "exe dll so dylib a o lib wasm class pyc pyo node elf sys drv com app ko");

const CATEGORY: Record<FileNature, FileCategory> = {
  image: "images",
  video: "videos",
  audio: "audio",
  document: "documents",
  text: "documents",
  page: "pages",
  model: "other",
  code: "code",
  data: "code",
  log: "other",
  archive: "other",
  program: "other",
};

/** Natures that mark a folder as somewhere a program wrote, not a person. */
const MACHINE_NATURES = new Set<FileNature>(["code", "log", "program"]);

const EVERYDAY = new Set<FileCategory>(["images", "videos", "audio", "documents", "pages"]);
const EVERYDAY_NATURES = new Set<FileNature>(["image", "video", "audio", "document", "text", "page", "model"]);

const LOG_NAME = /(?:^|[\s._-])(?:logs?|stdout|stderr|trace|traces|dump|crash|core|debug)(?:[\s._-]|$)/iu;

const baseName = (path: string): string => {
  // A file name, not a URL: "#" and "?" are ordinary characters in it.
  const clean = path.replace(/\\/gu, "/");
  return clean.slice(clean.lastIndexOf("/") + 1);
};

/** A file name's extension, lower case, without its dot ("" when it has none). */
export const fileExtensionOf = (name: string): string => /\.([A-Za-z0-9]{1,12})$/u.exec(baseName(name))?.[1]?.toLowerCase() ?? "";

const SPECIAL_NAMES: Record<string, FileNature> = {
  makefile: "code",
  dockerfile: "code",
  gemfile: "code",
  rakefile: "code",
  procfile: "code",
  license: "text",
  readme: "text",
};

const natureOfContentType = (contentType: string | null | undefined): FileNature | null => {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!type || type === "application/octet-stream" || type === "binary/octet-stream" || type === "application/unknown") return null;
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("model/")) return "model";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  if (type === "text/html" || type === "application/xhtml+xml") return "page";
  if (type === "text/plain") return "text";
  if (type === "application/pdf" || type === "text/markdown" || type === "text/csv" || type === "text/tab-separated-values" || type === "application/rtf" || type === "application/epub+zip") return "document";
  if (type.startsWith("application/vnd.openxmlformats-officedocument.") || type.startsWith("application/vnd.ms-") || type === "application/msword" || type.startsWith("application/vnd.oasis.opendocument.") || type.startsWith("application/vnd.apple.")) return "document";
  if (type === "application/json" || type.endsWith("+json") || type === "application/xml" || type === "text/xml" || type.endsWith("+xml") || type === "application/yaml" || type === "text/yaml" || type === "application/toml") return "data";
  if (type.includes("javascript") || type.includes("typescript") || type.startsWith("text/x-") || type === "text/css" || type === "application/x-sh" || type === "application/sql") return "code";
  if (type.includes("zip") || type.includes("tar") || type.includes("compressed") || type.includes("gzip") || type.includes("x-7z") || type.includes("rar") || type === "application/java-archive" || type === "application/vnd.android.package-archive") return "archive";
  if (type.includes("executable") || type.includes("x-msdownload") || type.includes("x-mach-binary") || type === "application/wasm" || type.includes("x-sharedlib")) return "program";
  return null;
};

const natureOf = (name: string, contentType?: string | null): FileNature | null => {
  const extension = fileExtensionOf(name);
  if (extension) {
    const known = NATURES[extension];
    if (known) return known;
  } else {
    const special = SPECIAL_NAMES[baseName(name).toLowerCase()];
    if (special) return special;
  }
  return natureOfContentType(contentType);
};

/** The category a file's own name or content type gives it, or null when neither says (the caller's fallback decides). */
export const fileCategoryOf = (name: string, contentType?: string | null): FileCategory | null => {
  const nature = natureOf(name, contentType);
  return nature ? CATEGORY[nature] : null;
};

export type FileForCategory = {
  /** The file's name or path (its extension and name decide most files). */
  name: string;
  /** The folder holding it, for plain text beside machine output; null outside any folder. */
  folder: string | null;
  contentType?: string | null;
  /** What the caller knows when the name and type don't say (an opener's kind, say); "other" if absent. */
  fallback?: FileCategory;
};

export type FileKind = {
  category: FileCategory;
  /** True when the list you land on shows it; the rest are under their filter, in their folder and in search. */
  everyday: boolean;
};

/**
 * Each file's category and whether it is everyday, in order, with plain text settled by
 * where it sits: a `.txt` is a document unless its name says log/trace/dump or its folder
 * also holds code, logs or programs, which makes it machine output (Other, not everyday).
 */
export function fileKinds(files: readonly FileForCategory[]): FileKind[] {
  const found = files.map((file) => natureOf(file.name, file.contentType));
  const machineFolders = new Set<string>();
  files.forEach((file, index) => {
    const nature = found[index];
    if (file.folder !== null && nature && MACHINE_NATURES.has(nature)) machineFolders.add(file.folder);
  });
  return files.map((file, index) => {
    const nature = found[index];
    if (!nature) {
      const category = file.fallback ?? "other";
      return { category, everyday: EVERYDAY.has(category) };
    }
    if (nature === "text" && (LOG_NAME.test(baseName(file.name).replace(/\.[^.]*$/u, "")) || (file.folder !== null && machineFolders.has(file.folder)))) {
      return { category: "other", everyday: false };
    }
    return { category: CATEGORY[nature], everyday: EVERYDAY_NATURES.has(nature) };
  });
}

/** The folder part of a path ("" at the top), with either slash. */
export const folderOfPath = (path: string): string => {
  const clean = path.replace(/\\/gu, "/");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
};