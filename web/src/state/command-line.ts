export const defaultRepositoryCommand = ["ghq", "list", "--full-path"];
export const defaultWorktreeCommand = ["git", "worktree", "add", "-b", "{branch}", "{path}"];

const tokenPattern = /(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g;
const partPattern = /\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"|([^'"\\]+)/g;

export function parseCommandLine(text: string): string[] {
  return (text.match(tokenPattern) ?? []).map((token) =>
    token.replaceAll(
      partPattern,
      (_, escaped?: string, single?: string, double?: string, plain?: string) =>
        escaped ?? single ?? double?.replaceAll(/\\(.)/g, "$1") ?? plain ?? "",
    ),
  );
}

export function formatCommandLine(tokens: readonly string[]): string {
  return tokens
    .map((token) =>
      /^[^\s'"\\]+$/.test(token) ? token : `"${token.replaceAll(/["\\]/g, String.raw`\$&`)}"`,
    )
    .join(" ");
}
