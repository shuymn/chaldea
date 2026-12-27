export type Source = { path: string; text: string };

const storageGlobals = /\b(?:localStorage|sessionStorage|indexedDB)\b/g;
const forbiddenPackages = /["'](?:xterm|@xterm|@wterm\/dom)(?:\/[^"']*)?["']/g;
const forbiddenRadius = /(?<![\d.])(?:6|999|9999)px\b/;
const rawScroll = /^overflow(?:-(?:x|y|block|inline))?\s*:[^;]*\b(?:auto|scroll)\b/i;
const blockingStatus = /\.(?:row-status|approval-header|question-header)(?![\w-])/;
const textInput = /<(?:input|textarea|Combobox\.Input)(?=[\s/>])/g;
const allowedIconSizes = new Set(["12", "14", "16"]);

export function cssViolations({ path, text }: Source): string[] {
  const definesTokens = path.endsWith("/tokens.css");
  const violations: string[] = [];
  const scopes: string[] = [];
  let segment = "";

  const declaration = () => {
    const value = segment.trim();
    segment = "";
    if (/^font-kerning\s*:\s*none\b/i.test(value) || /^descent-override\s*:/i.test(value)) {
      violations.push(value);
    }
    if (rawScroll.test(value) && !scrollsPane(path, scopes)) {
      violations.push(value);
    }
    if (definesTokens || value.startsWith("@")) {
      return;
    }
    if (/--text-warning\b/.test(value) && !scopes.some(targetsBlockingStatus)) {
      violations.push(value);
    }
    if (/#[\da-f]{3,8}\b/i.test(value)) {
      violations.push(value);
    }
    if (/^[\w-]*radius[\w-]*\s*:/i.test(value) && forbiddenRadius.test(value)) {
      violations.push(value);
    }
  };

  for (const character of text.replaceAll(/\/\*[\s\S]*?\*\//g, "")) {
    if (character === "{") {
      const prelude = segment.trim();
      segment = "";
      if (!prelude.startsWith("@") && !scopes.some(exemptsElementSelectors)) {
        const ancestors = scopes.filter((scope) => !scope.startsWith("@")).join(" ");
        violations.push(
          ...splitSelectors(prelude).filter((selector) =>
            isBareElement(`${ancestors} ${selector}`),
          ),
        );
      }
      scopes.push(prelude);
    } else if (character === "}") {
      declaration();
      scopes.pop();
    } else if (character === ";") {
      declaration();
    } else {
      segment += character;
    }
  }
  return violations;
}

function scrollsPane(path: string, scopes: readonly string[]): boolean {
  const attributes = String.raw`(?:\[[^\]]*\])*`;
  return (
    path.endsWith("/controls.css") &&
    new RegExp(`^\\.scroll-viewport${attributes}(?: &${attributes})*$`).test(scopes.join(" "))
  );
}

function targetsBlockingStatus(scope: string): boolean {
  return (
    !scope.startsWith("@") &&
    splitSelectors(scope).every((selector) =>
      blockingStatus.test(selector.replaceAll(/:not\([^)]*\)/g, "")),
    )
  );
}

function exemptsElementSelectors(scope: string): boolean {
  return /^@layer\s+reset$/.test(scope) || /^@(?:-webkit-)?keyframes\b/.test(scope);
}

function splitSelectors(prelude: string): string[] {
  return prelude.split(/,(?![^(]*\))/).map((selector) => selector.trim());
}

function isBareElement(selector: string): boolean {
  const relevant = selector.replaceAll(
    /::highlight\([^)]*\)|:(?:nth-[\w-]+|lang|dir)\([^)]*\)/g,
    "",
  );
  if (/[.#[]/.test(relevant)) {
    return false;
  }
  const elements = relevant.match(/(?<![\w:-])[a-z][\w-]*/gi) ?? [];
  return elements.some((element) => !["html", "body"].includes(element.toLowerCase()));
}

export function scriptViolations({ text }: Source): string[] {
  return [
    ...(text.match(storageGlobals) ?? []),
    ...(text.match(forbiddenPackages) ?? []),
    ...iconSizeViolations(text),
    ...autofillViolations(text),
  ];
}

function autofillViolations(text: string): string[] {
  return [...text.matchAll(textInput)]
    .filter((match) => {
      const attributes = openingTag(text.slice(match.index + match[0].length));
      return !/\sautoComplete="off"/.test(attributes) || !/\sdata-1p-ignore\b/.test(attributes);
    })
    .map(([tag]) => `${tag} invites autofill`);
}

function iconSizeViolations(text: string): string[] {
  const names = [...text.matchAll(/import\s+([^;]*?)\s+from\s+["']lucide-react(?:\/[^"']*)?["']/g)]
    .flatMap(([, clause = ""]) => clause.replaceAll(/[{}]/g, ",").split(","))
    .map((specifier) => specifier.trim().split(/\s+/).at(-1) ?? "")
    .filter(Boolean);

  return names.flatMap((name) =>
    [...text.matchAll(new RegExp(`<${RegExp.escape(name)}(?:\\.\\w+)?(?=[\\s/>])`, "g"))].flatMap(
      (match) => {
        const attributes = openingTag(text.slice(match.index + match[0].length));
        const size = /\ssize=(?:\{([^}]*)\}|["']([^"']*)["'])/.exec(attributes);
        const numbers = (size?.[1] ?? size?.[2] ?? "").match(/(?<![\w.])\d+(?:\.\d+)?/g) ?? [];
        return numbers
          .filter((number) => !allowedIconSizes.has(number))
          .map((number) => `${name} size ${number}`);
      },
    ),
  );
}

function openingTag(text: string): string {
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === "{") {
      depth++;
    } else if (character === "}") {
      depth--;
    } else if (character === ">" && depth === 0) {
      return text.slice(0, index);
    }
  }
  return text;
}
