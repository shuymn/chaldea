import { ChevronRight, MessageSquare, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useMobile } from "../host/posture";
import { useImeGuard } from "../input/useImeGuard";
import { awaitsOperator, needsTargets, waitingTargets } from "../state/interactions";
import type { PermissionOption, Question, QuestionAnswers, Session } from "../state/protocol";
import {
  answerOf,
  isAnswerable,
  submittedAnswers,
  toggleOption,
  writeAnswer,
} from "../state/questions";
import { sessionTitle } from "../state/sessions";
import { permissionWarnings, presentStep } from "../state/steps";
import type { PendingPermission, PendingQuestion } from "../state/transcript";
import { AttachButton } from "./ComposerSurface";
import { useOpenBeside } from "./FileCard";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { SessionControls } from "./SessionControls";
import { useSubagents } from "./children";

const choices = [
  { variant: "tertiary", label: "Decline" },
  { variant: "secondary", label: "Allow for session" },
  { variant: "primary", label: "Approve" },
] as const;

function variantOf({ kind }: PermissionOption): (typeof choices)[number]["variant"] {
  switch (kind) {
    case "reject_once":
    case "reject_always":
      return "tertiary";
    case "allow_always":
      return "secondary";
    default:
      return "primary";
  }
}

type ApprovalProps = { session: Session; permission: PendingPermission; headed: boolean };

function Approval({ session, permission, headed }: ApprovalProps) {
  const daemon = useDaemon();
  const [answering, setAnswering] = useState(false);
  const view = presentStep(permission.toolCall, { cwd: session.cwd, active: true });

  const respond = async (optionId: string) => {
    setAnswering(true);
    const { permissionId } = permission;
    const answer = { sessionId: session.id, permissionId, optionId };
    if (!(await daemon.attempt("permission.respond", answer))) {
      setAnswering(false);
    }
  };

  return (
    <>
      {headed && (
        <header className="approval-header">
          <ShieldAlert size={14} aria-hidden />
          <span className="approval-title">{view.request}</span>
        </header>
      )}
      <div className="approval-subject">
        <ScrollPane className="approval-scroll">
          <pre className="approval-command">{view.detail.fullCommand || view.target}</pre>
        </ScrollPane>
        <div className="approval-cwd">cwd: {session.cwd}</div>
        {permissionWarnings(permission.options).map((warning) => (
          <p key={warning} className="approval-warning">
            {warning}
          </p>
        ))}
      </div>
      <div className="dock-actions">
        {choices.flatMap(({ variant, label }) => {
          const options = permission.options.filter((option) => variantOf(option) === variant);
          return options.map((option) => (
            <button
              key={option.optionId}
              type="button"
              className="button"
              data-click-guard
              data-variant={variant}
              title={option.name}
              disabled={answering}
              onClick={() => void respond(option.optionId)}
            >
              {options.length > 1 ? option.name : label}
            </button>
          ));
        })}
      </div>
    </>
  );
}

type CustomAnswerProps = {
  question: Question;
  answers: QuestionAnswers;
  placeholder: string;
  onChange: (answers: QuestionAnswers) => void;
};

function CustomAnswer({ question, answers, placeholder, onChange }: CustomAnswerProps) {
  return (
    <input
      autoComplete="off"
      data-1p-ignore
      className="question-custom"
      type={question.secret ? "password" : "text"}
      aria-label="Custom answer"
      placeholder={placeholder}
      value={answerOf(answers, question).customText}
      onChange={(event) => onChange(writeAnswer(answers, question, event.target.value))}
    />
  );
}

type QuestionFieldProps = {
  question: Question;
  answers: QuestionAnswers;
  headed: boolean;
  custom: boolean;
  onChange: (answers: QuestionAnswers) => void;
};

function QuestionField({ question, answers, headed, custom, onChange }: QuestionFieldProps) {
  const { id: questionId, options, multiSelect, allowCustom } = question;
  const { selectedIds } = answerOf(answers, question);
  return (
    <div className="question-field" data-question={questionId}>
      <header className="question-header">
        {headed && <MessageSquare size={14} aria-hidden />}
        <span className="question-title">{question.question}</span>
      </header>
      {options.length > 0 && (
        <ScrollPane className="question-scroll">
          <div
            className="question-options"
            role={multiSelect ? "group" : "radiogroup"}
            aria-label={question.header || question.question}
          >
            {options.map(({ id, label, description }, index) => (
              <button
                key={id}
                type="button"
                role={multiSelect ? "checkbox" : "radio"}
                aria-checked={selectedIds.includes(id)}
                className="question-option"
                onClick={() => onChange(toggleOption(answers, question, id))}
              >
                <span className="question-key" aria-hidden>
                  {index + 1}
                </span>
                <span className="question-label">{label}</span>
                {description && <span className="question-description">{description}</span>}
              </button>
            ))}
          </div>
        </ScrollPane>
      )}
      {allowCustom && custom && (
        <CustomAnswer
          question={question}
          answers={answers}
          placeholder={options.length > 0 ? "Or type your own answer…" : "Type an answer…"}
          onChange={onChange}
        />
      )}
    </div>
  );
}

type QuestionFormProps = {
  session: Session;
  question: PendingQuestion;
  headed: boolean;
  docked: boolean;
};

function QuestionForm({ session, question: pending, headed, docked }: QuestionFormProps) {
  const { questionId, questions } = pending;
  const daemon = useDaemon();
  const [answering, setAnswering] = useState(false);
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  const answerable = !answering && isAnswerable(questions, answers);

  const respond = async (action: "accept" | "decline", submitted: QuestionAnswers) => {
    setAnswering(true);
    const response = { sessionId: session.id, questionId, action, answers: submitted };
    if (!(await daemon.attempt("question.respond", response))) {
      setAnswering(false);
    }
  };
  const answer = () => {
    if (answerable) {
      void respond("accept", submittedAnswers(questions, answers));
    }
  };
  const ime = useImeGuard((event) => {
    const { key, metaKey, ctrlKey, altKey } = event;
    const target = event.target as HTMLElement;
    const typing = target instanceof HTMLInputElement;
    if (key === "Enter" && (typing || (answerable && !target.closest(".dock-actions")))) {
      event.preventDefault();
      answer();
      return;
    }
    if (typing || metaKey || ctrlKey || altKey || !/^[1-9]$/.test(key)) {
      return;
    }
    const asked = target.closest<HTMLElement>("[data-question]")?.dataset.question;
    const question = questions.find(({ id, options }) =>
      asked === undefined ? options.length > 0 : id === asked,
    );
    const option = question?.options[Number(key) - 1];
    if (question && option) {
      event.preventDefault();
      setAnswers(toggleOption(answers, question, option.id));
    }
  });

  const [only] = questions;
  const noted = docked && questions.length === 1 && only?.allowCustom === true;
  return (
    <div className="question-form" role="group" aria-label={pending.message} tabIndex={-1} {...ime}>
      <div className="question-fields">
        {questions.map((question, index) => (
          <QuestionField
            key={question.id}
            question={question}
            answers={answers}
            headed={headed && index === 0}
            custom={!noted}
            onChange={setAnswers}
          />
        ))}
      </div>
      <div className="dock-actions">
        {docked && <AttachButton />}
        {noted && only && (
          <CustomAnswer
            question={only}
            answers={answers}
            placeholder={only.options.length > 0 ? "Add your own answer…" : "Type an answer…"}
            onChange={setAnswers}
          />
        )}
        {docked && <SessionControls session={session} />}
        <button
          type="button"
          className="button"
          data-click-guard
          data-variant="tertiary"
          disabled={answering}
          onClick={() => void respond("decline", {})}
        >
          Skip
        </button>
        <button
          type="button"
          className="button"
          data-click-guard
          data-variant="primary"
          disabled={!answerable}
          onClick={answer}
        >
          Answer
        </button>
      </div>
    </div>
  );
}

function TargetPill(props: { session: Session; active: boolean; onSelect: () => void }) {
  const { session, active, onSelect } = props;
  const title = useDaemonState((state) => sessionTitle(session, state.transcripts[session.id]));
  return (
    <button type="button" className="dock-target" aria-pressed={active} onClick={onSelect}>
      <HarnessGlyph target={session.target} />
      <span className="truncate">{title}</span>
    </button>
  );
}

export function InteractionDock({ session }: { session: Session }) {
  const daemon = useDaemon();
  const openBeside = useOpenBeside(session.id);
  const subagents = useSubagents(session.id);
  const transcripts = useDaemonState((state) => state.transcripts);
  const connected = useDaemonState((state) => state.connection === "open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const mobile = useMobile();
  const waiting = useMemo(
    () => waitingTargets([session, ...subagents], transcripts),
    [session, subagents, transcripts],
  );

  useEffect(() => {
    if (connected) {
      for (const { id } of subagents.filter(awaitsOperator)) {
        void daemon.ensureTranscript(id);
      }
    }
  }, [daemon, connected, subagents]);

  const selected = waiting.find((target) => target.session.id === selectedId) ?? waiting[0];
  if (!selected) {
    return null;
  }
  const { session: owner, interaction } = selected;
  const approving = interaction.kind === "approval";
  const targeted = needsTargets(waiting, session.id);
  const docked = mobile && !approving && !targeted;
  const StatusIcon = approving ? ShieldAlert : MessageSquare;
  return (
    <section
      className="dock-card"
      data-docked={docked || undefined}
      aria-label={approving ? "Approval request" : "Question"}
    >
      {targeted && (
        <header className={`dock-targets ${approving ? "approval-header" : "question-header"}`}>
          <StatusIcon size={14} className="dock-status" aria-hidden />
          <div className="dock-target-list" role="group" aria-label="Waiting agents">
            {waiting.map((target) => (
              <TargetPill
                key={target.session.id}
                session={target.session}
                active={target === selected}
                onSelect={() => setSelectedId(target.session.id)}
              />
            ))}
          </div>
          {owner.id !== session.id && (
            <button
              type="button"
              className="dock-open"
              onClick={() => openBeside({ kind: "subagents", openSessionId: owner.id })}
            >
              Open tab
              <ChevronRight size={12} aria-hidden />
            </button>
          )}
        </header>
      )}
      {interaction.kind === "approval" ? (
        <Approval
          key={interaction.permission.permissionId}
          session={owner}
          permission={interaction.permission}
          headed={!targeted}
        />
      ) : (
        <QuestionForm
          key={interaction.question.questionId}
          session={owner}
          question={interaction.question}
          headed={!targeted}
          docked={docked}
        />
      )}
    </section>
  );
}
