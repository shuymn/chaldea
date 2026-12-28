export type LineRange = { line?: number; endLine?: number };
export type FileReference = LineRange & { path: string };
export type FileCategory = "archive" | "image" | "text" | "code" | "file";

const sentinel = "/__chaldea_file__";
const extensions: Readonly<Record<Exclude<FileCategory, "file">, ReadonlySet<string>>> = {
  archive: new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "zst"]),
  image: new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico"]),
  text: new Set(["md", "markdown", "txt", "rst", "adoc", "pdf"]),
  code: new Set(
    (
      "ts mts cts tsx js mjs cjs jsx json jsonc ndjson go rs py rb java kt kts swift c h cc cpp hpp " +
      "cs php sh bash zsh fish lua sql html htm css scss xml yaml yml toml ini conf env diff patch " +
      "proto graphql tf nix vue svelte zig zon roc mbt mbti mbtx dart ex exs erl hs ml scala clj r jl pl ps1 mod sum lock"
    ).split(" "),
  ),
};
const categories = Object.keys(extensions) as (keyof typeof extensions)[];

const scheme = /^[a-z][a-z\d+.-]*:/i;
const lineFragment = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/;
const lineSuffix = /:(\d+)(?::\d+)?$/;

export const fileName = (path: string): string => path.split("/").findLast(Boolean) ?? path;

export const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";

export function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function fileCategory(path: string): FileCategory {
  const extension = extensionOf(path);
  return categories.find((category) => extensions[category].has(extension)) ?? "file";
}

function lineRange(first: string | null | undefined, last?: string | null): LineRange {
  const [line, endLine] = [Number(first ?? 0), Number(last ?? 0)];
  return line === 0 ? {} : { line, ...(endLine > line && { endLine }) };
}

export function rangeSuffix({ line, endLine }: LineRange, separator = ":"): string {
  return line === undefined
    ? ""
    : `${separator}${line}${endLine === undefined ? "" : `-${endLine}`}`;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function localPath(destination: string): string | null {
  if (/^file:/i.test(destination)) {
    const url = URL.parse(destination);
    return url && (url.host === "" || url.host === "localhost") ? url.pathname + url.hash : null;
  }
  if (destination.startsWith("//")) {
    return null;
  }
  const [path = ""] = destination.split(/[?#]/, 1);
  const named = lineSuffix.test(path) && fileCategory(path.replace(lineSuffix, "")) !== "file";
  return path !== "" && (named || !scheme.test(path)) ? destination : null;
}

export function fileReference(destination: string): FileReference | null {
  const local = localPath(destination.trim());
  if (local === null) {
    return null;
  }
  const hash = local.indexOf("#");
  const fragment = hash < 0 ? "" : local.slice(hash + 1);
  const [raw = ""] = local.split(/[?#]/, 1);
  const [, first = lineSuffix.exec(raw)?.[1], last] = lineFragment.exec(fragment) ?? [];
  const path = decoded(raw.replace(lineSuffix, ""));
  return path === "" ? null : { path, ...lineRange(first, last) };
}

export function fileLink({ path, ...range }: FileReference): string {
  return `${sentinel}?path=${encodeURIComponent(path)}${rangeSuffix(range, "&lines=")}`;
}

export function linkedFile(href: string): FileReference | null {
  if (!href.startsWith(`${sentinel}?`)) {
    return null;
  }
  const query = new URLSearchParams(href.slice(sentinel.length));
  const [first, last] = (query.get("lines") ?? "").split("-");
  return { path: query.get("path") ?? "", ...lineRange(first, last) };
}

export function resolvePath(directory: string, path: string): string {
  const segments: string[] = [];
  const home = path === "~" || path.startsWith("~/");
  const rooted = home ? path.slice(1) : path.startsWith("/") ? path : `${directory}/${path}`;
  for (const segment of rooted.split("/")) {
    if (segment === "..") {
      segments.pop();
    } else if (segment !== "" && segment !== ".") {
      segments.push(segment);
    }
  }
  const resolved = `/${segments.join("/")}`;
  return home ? `~${resolved === "/" ? "" : resolved}` : resolved;
}

export function attachmentUrl(id: string, download = false): string {
  return `./attachments/${encodeURIComponent(id)}${download ? "?download=1" : ""}`;
}

export function fileUrl(sessionId: string, path: string, download = false): string {
  const url = `./files/${encodeURIComponent(sessionId)}?path=${encodeURIComponent(path)}`;
  return download ? `${url}&download=1` : url;
}
