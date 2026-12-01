import {
  array,
  boundedText,
  EdgeParseError,
  json,
  nonEmptyString,
  object,
  oneOf,
  optional,
  parser,
  tagged,
  type EdgeJson,
  type Reader,
} from "./parse";
import { sha256Hex } from "./sha256";

function boundedList<T>(readItem: Reader<T>, maxItems: number): Reader<T[]> {
  const read = array(readItem);
  return (value, path) => {
    if (Array.isArray(value) && value.length > maxItems) {
      throw new EdgeParseError(
        "invalid_value",
        path,
        `expected at most ${maxItems} entries`,
      );
    }
    return read(value, path);
  };
}

function singleLineText(maxLength: number): Reader<string> {
  const read = boundedText(maxLength);
  return (value, path) => {
    const text = read(value, path);
    if (/[\r\n\u0085\u2028\u2029]/u.test(text)) {
      throw new EdgeParseError("invalid_value", path, "expected a single line");
    }
    return text;
  };
}

const readOptionId = boundedText(128);
const readOptions = boundedList(
  object({
    id: readOptionId,
    label: singleLineText(128),
    kind: optional(
      oneOf("allow_once", "allow_always", "reject_once", "reject_always"),
    ),
  }),
  16,
);

const readAnswerMap: Reader<Record<string, string[]>> = (value, path) => {
  const map = json(value, path);
  if (
    map === null ||
    typeof map !== "object" ||
    Array.isArray(map) ||
    Object.keys(map).length > 32
  ) {
    throw new EdgeParseError(
      "invalid_value",
      path,
      "expected a bounded map of answers",
    );
  }
  const readValues = boundedList(boundedText(4_000), 16);
  return Object.fromEntries(
    Object.entries(map).map(([id, values]) => [
      boundedText(256)(id, path),
      readValues(values, `${path}.${id}`),
    ]),
  );
};

const readElicitationContent: Reader<Record<string, EdgeJson>> = (
  value,
  path,
) => {
  const content = json(value, path);
  if (
    content === null ||
    typeof content !== "object" ||
    Array.isArray(content) ||
    JSON.stringify(content).length > 32_768
  ) {
    throw new EdgeParseError(
      "invalid_value",
      path,
      "expected an elicitation content object",
    );
  }
  return content;
};

const readCanonicalPromptAnswer = tagged("type", {
  allow: object({ type: oneOf("allow") }),
  deny: object({
    type: oneOf("deny"),
    message: optional(boundedText(2_000, true)),
  }),
  answers: object({ type: oneOf("answers"), answers: readAnswerMap }),
  option: object({ type: oneOf("option"), option_id: readOptionId }),
  elicitation: object({
    type: oneOf("elicitation"),
    action: oneOf("accept", "decline", "cancel"),
    content: optional(readElicitationContent),
  }),
  cancel: object({ type: oneOf("cancel") }),
});

export type PromptAnswer = ReturnType<typeof readCanonicalPromptAnswer>;

export const parsePromptAnswer = parser(readCanonicalPromptAnswer);

export function validatePromptAnswer(answer: EdgeJson, path: string): void {
  readCanonicalPromptAnswer(answer, path);
}

export const readPromptAnswer: Reader<EdgeJson> = (value, path) =>
  readCanonicalPromptAnswer(value, path);

export const readPromptOpened = object({
  prompt_id: nonEmptyString,
  kind: nonEmptyString,
  tool_call_id: optional(boundedText(256)),
  tool_name: optional(boundedText(128)),
  summary: optional(singleLineText(500)),
  options: optional((value, path) => {
    const options = readOptions(value, path);
    if (options.length === 0) {
      throw new EdgeParseError(
        "invalid_value",
        path,
        "expected at least one option",
      );
    }
    const ids = new Set<string>();
    for (const [index, { id }] of options.entries()) {
      if (ids.has(id)) {
        throw new EdgeParseError(
          "invalid_value",
          `${path}[${index}].id`,
          "expected a unique option ID",
        );
      }
      ids.add(id);
    }
    return options;
  }),
});

export type PromptOpened = ReturnType<typeof readPromptOpened>;

export function classifyPrompt(
  prompt: PromptOpened,
  verifiedKind?: "question",
): "routine" | "escalation" {
  const { kind, summary } = prompt;
  if (!summary?.trim()) return "escalation";
  if (verifiedKind === "question" && kind === "question") return "routine";
  return "escalation";
}

export type PromptDigestPayload = {
  readonly prompt_id: string;
  readonly turn_id?: string;
  readonly kind: string;
  readonly summary?: string;
  readonly question_type?: string;
  readonly url?: string;
  readonly schema?: unknown;
  readonly options?: readonly {
    readonly id: string;
    readonly label: string;
    readonly kind?: string;
  }[];
  readonly questions?: readonly {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly multiple?: boolean;
    readonly allow_text?: boolean;
    readonly options?: readonly {
      readonly id: string;
      readonly label: string;
      readonly description?: string;
    }[];
  }[];
  readonly tool?: {
    readonly name?: string;
    readonly call_id?: string;
    readonly command?: string;
    readonly aspects?: readonly {
      readonly permission: string;
      readonly patterns: readonly string[];
      readonly always: readonly string[];
    }[];
  };
  readonly context?: {
    readonly intent?: string;
    readonly subagent_type?: string;
    readonly removals?: unknown;
  };
};

export const PROMPT_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

function canonicalJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("A prompt digest cannot hold a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item) ?? "null").join(",")}]`;
  if (typeof value === "object") {
    const fields = Object.keys(value)
      .sort()
      .flatMap((key) => {
        const text = canonicalJson((value as Record<string, unknown>)[key]);
        return text === undefined ? [] : [`${JSON.stringify(key)}:${text}`];
      });
    return `{${fields.join(",")}}`;
  }
  throw new TypeError(`A prompt digest cannot hold a ${typeof value}`);
}

export function canonicalPromptPayload(payload: PromptDigestPayload): string {
  return canonicalJson({ ...payload, v: 1 })!;
}

export function promptDigest(payload: PromptDigestPayload): string {
  return `sha256:${sha256Hex(canonicalPromptPayload(payload))}`;
}
