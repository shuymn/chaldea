import { useLayoutEffect, useState, type RefObject } from "react";

import { nothingFound, useFinder } from "./finder";
import { TextFind, type TextScope } from "./text-find";

type Scope = Omit<TextScope, "root" | "viewport"> & {
  root: RefObject<HTMLElement | null>;
  viewport: RefObject<HTMLElement | null>;
};

export function useTextFind({ root, viewport, prepare, beforeReveal }: Scope) {
  const { highlights } = useFinder();
  const [result, setResult] = useState(nothingFound);
  const [engine] = useState(
    () =>
      new TextFind({
        highlights,
        onChange: (next) =>
          setResult((previous) =>
            previous.count === next.count && previous.index === next.index ? previous : next,
          ),
      }),
  );
  useLayoutEffect(() =>
    engine.attach({ root: root.current, viewport: viewport.current, prepare, beforeReveal }),
  );
  return { engine, result };
}
