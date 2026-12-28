import { copiedText, readPrompt } from "../state/prompt";
import type { Prompt } from "../state/protocol";

export type Pasted = { text: string; html: string; fileNames: readonly string[] };

const baseName = (path: string) => path.trim().split(/[/\\]/).at(-1) ?? "";

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function namesFiles(text: string, fileNames: readonly string[]): boolean {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .every(
      (line) => fileNames.includes(baseName(line)) || fileNames.includes(baseName(decoded(line))),
    );
}

function isStandaloneImage(html: string): boolean {
  const prose = html
    .replaceAll(/<!--[\s\S]*?-->|<(style|script|title)\b[\s\S]*?<\/\1>|<[^>]*>/gi, "")
    .replaceAll(/&nbsp;|&#160;/gi, " ");
  return /<img\b/i.test(html) && prose.trim() === "";
}

export function pastesAsText({ text, html, fileNames }: Pasted): boolean {
  return (
    fileNames.length > 0 &&
    text.trim() !== "" &&
    !namesFiles(text, fileNames) &&
    !isStandaloneImage(html)
  );
}

const copiedPrompt = /<span\b[^>]*\sdata-chaldea-prompt="([^"]*)"/i;

function baseOf(pageHref: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(new URL(".", pageHref).href)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function promptClipboardHtml(prompt: Prompt, pageHref: string): string {
  const payload = encodeURIComponent(JSON.stringify({ base: baseOf(pageHref), prompt }));
  const text = escapeHtml(copiedText(prompt)).replaceAll(/\r\n?|\n/g, "<br>");
  return `<meta charset="utf-8"><span data-chaldea-prompt="${payload}">${text}</span>`;
}

export function readCopiedPrompt(html: string, pageHref: string): Prompt | null {
  const payload = copiedPrompt.exec(html)?.[1];
  if (payload === undefined) {
    return null;
  }
  try {
    const copied = JSON.parse(decodeURIComponent(payload)) as {
      base?: unknown;
      prompt?: unknown;
    } | null;
    if (copied?.base !== baseOf(pageHref)) {
      return null;
    }
    const prompt = readPrompt(copied.prompt);
    return prompt.parts.length > 0 ? prompt : null;
  } catch {
    return null;
  }
}
