import { describe, expect, test } from "vitest";

import type { Question } from "./protocol";
import { answerOf, isAnswerable, submittedAnswers, toggleOption, writeAnswer } from "./questions";

const question = (id: string, changes: Partial<Question> = {}): Question => ({
  id,
  header: "",
  question: id,
  type: "string",
  options: [
    { id: "1", label: "One" },
    { id: "2", label: "Two" },
  ],
  multiSelect: false,
  allowCustom: true,
  secret: false,
  required: false,
  ...changes,
});

describe("questionnaires", () => {
  const plan = question("q1", { required: true });
  const areas = question("q2", { type: "array", multiSelect: true });
  const token = question("q3", { options: [], secret: true });
  const questions = [plan, areas, token];

  test("options follow their question", () => {
    const single = toggleOption(toggleOption({}, plan, "1"), plan, "2");
    expect(answerOf(single, plan).selectedIds).toEqual(["2"]);
    expect(answerOf(toggleOption(single, plan, "2"), plan).selectedIds).toEqual([]);
    const several = toggleOption(toggleOption(single, areas, "1"), areas, "2");
    expect(answerOf(several, areas).selectedIds).toEqual(["1", "2"]);
    expect(answerOf(several, plan).selectedIds).toEqual(["2"]);
  });

  test("a single choice and a custom answer replace each other", () => {
    const written = writeAnswer(toggleOption({}, plan, "1"), plan, "mine");
    expect(answerOf(written, plan)).toEqual({ selectedIds: [], customText: "mine" });
    const chosen = toggleOption(written, plan, "2");
    expect(answerOf(chosen, plan)).toEqual({ selectedIds: ["2"], customText: "" });
    expect(answerOf(writeAnswer(chosen, plan, " "), plan).selectedIds).toEqual(["2"]);
    const several = writeAnswer(toggleOption({}, areas, "1"), areas, "mine");
    expect(answerOf(toggleOption(several, areas, "2"), areas)).toEqual({
      selectedIds: ["1", "2"],
      customText: "mine",
    });
  });

  test("required questions hold the form", () => {
    expect(isAnswerable(questions, {})).toBe(false);
    expect(isAnswerable(questions, toggleOption({}, areas, "1"))).toBe(false);
    expect(isAnswerable(questions, writeAnswer({}, plan, "  "))).toBe(false);
    expect(isAnswerable(questions, writeAnswer({}, plan, "mine"))).toBe(true);
    expect(isAnswerable([areas], {})).toBe(false);
  });

  test("only answered questions are sent", () => {
    const answers = writeAnswer(writeAnswer({}, plan, " mine "), token, " kept ");
    expect(submittedAnswers(questions, answers)).toEqual({
      q1: { selectedIds: [], customText: "mine" },
      q3: { selectedIds: [], customText: " kept " },
    });
  });
});
