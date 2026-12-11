import { COPY_PROMPT_LABELS } from "@/components/copy-prompt-labels";
import { MODEL_STRIP_LABELS } from "@/components/problems/model-strip-labels";
import { ANSWER_GROUPS, PRICE_LINE, TRIAL_LINE } from "@/lib/answers";
import { LOCALIZABLE_ANSWER_PAGES, textProjection, type TextTree } from "@/lib/answers-i18n";
import { PLAN_MATRIX, PLAN_MATRIX_SOURCES } from "@/lib/plan-matrix";
import { DEMO_CAPTIONS, DEMO_UI } from "@/lib/demo";
import { RUN_RESULTS, RUN_RESULT_LABELS } from "@/lib/run-results";
import { TASK_CLIPS, TASK_CLIP_LABELS } from "@/lib/task-clips";

/** Real runs shown on translated pages. */
const RUNS_SHOWN = new Set(LOCALIZABLE_ANSWER_PAGES.flatMap((page) => [page.run, page.compare?.run]).filter(Boolean));

const groupTitle = (kind: string) => ANSWER_GROUPS.find((group) => group.kind === kind)?.title ?? "";

/** /ai index and the shared chrome of /ai/<slug> pages. */
export const ai = {
  index: {
    title: "Stella compared and explained",
    description:
      "Honest comparisons of Stella (stella.sh) with the ChatGPT, Claude, Copilot and Gemini apps, and plain answers on using your ChatGPT, Claude or Gemini plan on your computer.",
    heading: "Compared and explained.",
    intro:
      "How Stella stacks up against the apps you know, and how to use the ChatGPT, Claude or Gemini plan you already pay for.",
  },
  /** Group headings on the index and in "more" lists (English source: ANSWER_GROUPS in lib/answers.ts). */
  groups: {
    compare: groupTitle("compare"),
    guide: groupTitle("guide"),
    answer: groupTitle("answer"),
  },
  breadcrumbAnswers: "Stella answers",
  /** Offer text in the SoftwareApplication JSON-LD (lib/answers.ts PRICE_LINE and TRIAL_LINE). */
  offerDescription: `${PRICE_LINE} ${TRIAL_LINE}`,

  sideBySide: "Side by side.",
  sideBySideLink: "Side by side",
  feature: "Feature",
  pickThem: "Pick the {them} if",
  pickStella: "Pick Stella if",
  sourcesLabel: "Sources:",
  listSeparator: ", ",
  sourcesEnd: ".",
  compareMethod:
    "The recording is from Stella, made by FromYou LLC, the company behind Stella. We didn’t run the same task in {them}; its column comes from its own pages.",
  shortAnswer: "The short answer.",
  shortAnswerLabel: "The short answer",
  stepsTitle: "How to do it.",
  questions: "Questions.",
  moreQuestions: "More questions",
  moreAbout: "More about Stella",
  whatStellaDoes: "What Stella does",
  moreComparisons: "More comparisons",
  allAnswers: "All answers",
  where: "Where",
  no: "No",
  /** Names every column of a table, for a cell that spans them all: "{items}" is the rest joined by listSeparator. */
  allColumns: "{items} and {last}",
  cost: {
    show: "Show cost",
    month: "A month",
    year: "A year",
    extra: "{amount} extra",
  },

  planMatrix: {
    title: "One paid AI plan, four assistants.",
    sub: "You pay for ChatGPT, Claude or Gemini. Here is how far that one plan goes in each.",
    with: "With",
    checked: "Checked on <time>{date}</time> against each product’s own docs.",
    /** Rows of the plan matrix (English source: PLAN_MATRIX in lib/plan-matrix.ts). */
    rows: textProjection(PLAN_MATRIX) as TextTree,
    /** Source link labels (English source: PLAN_MATRIX_SOURCES). */
    sources: textProjection(PLAN_MATRIX_SOURCES) as TextTree,
  },

  selfChange: {
    title: "One real change.",
    beforeAlt: "Stella before the change: a blue send button and blue message bubble",
    beforeCaption: "Before: blue, as Stella ships.",
    afterAlt: "Stella after the change: a teal send button and teal message bubbles, with an Undo card under the report",
    afterCaption: "After: teal, about 80 seconds later, with Undo on the card.",
    facts: [
      {
        term: "What changed",
        detail:
          "Stella’s own code. One change to two interface files, made while the app kept running, and live as soon as the task finished.",
      },
      {
        term: "How it goes back",
        detail:
          "Undo on the card under the report restores the app as it was. With Automatic updates on, deeper changes go in once you step away from Stella; Update puts them in right away.",
      },
      {
        term: "Not a theme, file or skill",
        detail:
          "A theme picks from colours the app already has, a made file or app sits beside Stella, and a skill teaches it a task. Here the app itself was rewritten.",
      },
      {
        term: "Recorded on",
        detail:
          "Stella build d310fcbaa, Claude Opus through Claude Code, Linux, in a test copy. The video cuts the wait; nothing is retouched.",
      },
    ],
    /** Caption of the recording (English source: TASK_CLIPS.self in lib/task-clips.ts). */
    clipCaption: TASK_CLIPS.self.caption,
  },

  /** Around a real run (English source: RUN_RESULT_LABELS and RUN_RESULTS in lib/run-results.ts). The asks stay as typed. */
  run: {
    ...RUN_RESULT_LABELS,
    notes: Object.fromEntries(
      Object.entries(RUN_RESULTS)
        .filter(([id]) => RUNS_SHOWN.has(id as keyof typeof RUN_RESULTS))
        .map(([id, run]) => [id, run.note]),
    ) as Record<string, string>,
  },
  /** Around a recording (English source: TASK_CLIP_LABELS in lib/task-clips.ts). */
  clip: { ...TASK_CLIP_LABELS },
  /** The copy-prompt button (English source: components/copy-prompt-labels.ts). */
  copy: { ...COPY_PROMPT_LABELS },
  /** The "Runs on" strip (English source: components/problems/model-strip-labels.ts). */
  models: { ...MODEL_STRIP_LABELS },

  guide: {
    whyTitle: "Better than a browser chat.",
    justAsk: "Just ask, like this.",
    allGuides: "All {niche} guides",
    more: "More.",
    demoLabel: "An example chat with Stella: {headline}",
  },

  /** The example chat (English source: DEMO_CAPTIONS and DEMO_UI in lib/demo.ts). */
  demoCaptions: { ...DEMO_CAPTIONS },
  demo: { ...DEMO_UI },
};
