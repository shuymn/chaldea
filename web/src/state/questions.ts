import type { Question, QuestionAnswer, QuestionAnswers } from "./protocol";

export function answerOf(answers: QuestionAnswers, { id }: Question): Required<QuestionAnswer> {
  const { selectedIds = [], customText = "" } = answers[id] ?? {};
  return { selectedIds, customText };
}

export function isAnswered(answers: QuestionAnswers, question: Question): boolean {
  const { selectedIds, customText } = answerOf(answers, question);
  return selectedIds.length > 0 || customText.trim() !== "";
}

export function answeredCount(questions: readonly Question[], answers: QuestionAnswers): number {
  return questions.filter((question) => isAnswered(answers, question)).length;
}

export function toggleOption(
  answers: QuestionAnswers,
  question: Question,
  optionId: string,
): QuestionAnswers {
  const { selectedIds, customText } = answerOf(answers, question);
  const others = selectedIds.filter((id) => id !== optionId);
  const added = question.multiSelect ? [...selectedIds, optionId] : [optionId];
  return {
    ...answers,
    [question.id]: {
      selectedIds: others.length < selectedIds.length ? others : added,
      customText: question.multiSelect ? customText : "",
    },
  };
}

export function writeAnswer(
  answers: QuestionAnswers,
  question: Question,
  customText: string,
): QuestionAnswers {
  const replaces = !question.multiSelect && customText.trim() !== "";
  const selectedIds = replaces ? [] : answerOf(answers, question).selectedIds;
  return { ...answers, [question.id]: { selectedIds, customText } };
}

export function isAnswerable(questions: readonly Question[], answers: QuestionAnswers): boolean {
  return (
    questions.some((question) => isAnswered(answers, question)) &&
    questions.every((question) => !question.required || isAnswered(answers, question))
  );
}

export function submittedAnswers(
  questions: readonly Question[],
  answers: QuestionAnswers,
): QuestionAnswers {
  return Object.fromEntries(
    questions
      .filter((question) => isAnswered(answers, question))
      .map((question) => {
        const { selectedIds, customText } = answerOf(answers, question);
        const text = question.secret ? customText : customText.trim();
        return [question.id, { selectedIds, customText: text }];
      }),
  );
}
