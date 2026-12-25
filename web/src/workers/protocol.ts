import type { CodeLines } from "@earendil-works/elanor-code-themes/shiki";

export type HighlightRequest = { id: number; code: string; language: string };
export type HighlightResponse = { id: number; lines: CodeLines | null };
