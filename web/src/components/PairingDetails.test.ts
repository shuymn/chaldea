import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { QrCode } from "./PairingDetails";

const rendered = (length: number) =>
  renderToStaticMarkup(createElement(QrCode, { text: "x".repeat(length) }));

test("a pairing link is drawn as a code", () => {
  expect(rendered(400)).toContain("<path");
  expect(rendered(400)).not.toContain('role="alert"');
});

test("a link too long for a code is explained", () => {
  expect(rendered(2000)).toContain('role="alert"');
  expect(rendered(2000)).not.toContain("<svg");
});
