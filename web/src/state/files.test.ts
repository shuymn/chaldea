import { describe, expect, test } from "vitest";

import {
  directoryOf,
  extensionOf,
  fileCategory,
  fileLink,
  fileName,
  fileReference,
  fileUrl,
  linkedFile,
  resolvePath,
} from "./files";

describe("file links", () => {
  test.each([
    ["src/main.ts", { path: "src/main.ts" }],
    ["./a/../b.zip", { path: "./a/../b.zip" }],
    ["/srv/dist/app.zip", { path: "/srv/dist/app.zip" }],
    ["src/main.ts#L18", { path: "src/main.ts", line: 18 }],
    ["src/main.ts#L18-L20", { path: "src/main.ts", line: 18, endLine: 20 }],
    ["src/main.ts#L18-32", { path: "src/main.ts", line: 18, endLine: 32 }],
    ["src/main.ts#L18C2-L32C8", { path: "src/main.ts", line: 18, endLine: 32 }],
    ["src/main.ts#L18-L2", { path: "src/main.ts", line: 18 }],
    ["src/main.ts#L18-L18", { path: "src/main.ts", line: 18 }],
    ["src/main.ts#L0", { path: "src/main.ts" }],
    ["src/main.ts:18", { path: "src/main.ts", line: 18 }],
    ["main.ts:18:5", { path: "main.ts", line: 18 }],
    ["main.roc:12", { path: "main.roc", line: 12 }],
    ["lib.mbt:8", { path: "lib.mbt", line: 8 }],
    ["pkg.generated.mbti:4", { path: "pkg.generated.mbti", line: 4 }],
    ["script.mbtx:2", { path: "script.mbtx", line: 2 }],
    ["build.zig.zon:5", { path: "build.zig.zon", line: 5 }],
    ["README.md#usage", { path: "README.md" }],
    ["docs/%E9%A1%8C%20one.md", { path: "docs/題 one.md" }],
    ["100%.txt", { path: "100%.txt" }],
    ["file:///srv/a%20b.go#L3", { path: "/srv/a b.go", line: 3 }],
    ["file://localhost/srv/a.go:4", { path: "/srv/a.go", line: 4 }],
    ["Makefile", { path: "Makefile" }],
  ])("%s names a file", (destination, reference) => {
    expect(fileReference(destination)).toEqual(reference);
    expect(linkedFile(fileLink(reference))).toEqual(reference);
  });

  test.each([
    "https://example.com/a.ts",
    "mailto:a@example.com",
    "javascript:alert(1)",
    "localhost:3000",
    "example.com:8080",
    "//host/a.ts",
    "file://host/a.ts",
    "#usage",
    "?q=1",
    "",
  ])("%s names no file", (destination) => {
    expect(fileReference(destination)).toBeNull();
  });

  test("other addresses are not taken for files", () => {
    expect(linkedFile("https://example.com/__chaldea_file__?path=x")).toBeNull();
  });
});

test("paths resolve like POSIX paths", () => {
  expect(resolvePath("/srv/app", "src/./a/../b.ts")).toBe("/srv/app/src/b.ts");
  expect(resolvePath("/srv/app", "../../../x")).toBe("/x");
  expect(resolvePath("/srv/app", "/etc//hosts")).toBe("/etc/hosts");
  expect(resolvePath("/srv/app", "~/.config/./x/../targets.json")).toBe("~/.config/targets.json");
  expect(["~", "~/", "~/../x"].map((path) => resolvePath("/srv", path))).toEqual(["~", "~", "~/x"]);
  expect(resolvePath("/srv", "~other/x")).toBe("/srv/~other/x");
  expect([directoryOf("/a/b.ts"), directoryOf("/b.ts")]).toEqual(["/a", "/"]);
  expect([fileName("/a/b.ts"), fileName("/")]).toEqual(["b.ts", "/"]);
});

test("files are recognized by their extension", () => {
  const paths = [
    "a.tar.gz",
    "b.PNG",
    "c.md",
    "d.ts",
    "e.roc",
    "f.mbt",
    "g.mbti",
    "h.mbtx",
    "i.zig",
    "build.zig.zon",
    "j",
    ".env",
    "k.bin",
  ];
  expect(paths.map(fileCategory)).toEqual([
    "archive",
    "image",
    "text",
    "code",
    "code",
    "code",
    "code",
    "code",
    "code",
    "code",
    "file",
    "code",
    "file",
  ]);
  expect(extensionOf("/a.b/c")).toBe("");
});

test("addresses keep unusual names", () => {
  expect(fileUrl("s/1", "/a b&c.zip", true)).toBe("./files/s%2F1?path=%2Fa%20b%26c.zip&download=1");
  expect(fileUrl("s", "/a.png")).toBe("./files/s?path=%2Fa.png");
});
