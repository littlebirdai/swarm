import * as Data from "effect/Data";
import type { UncheckableReason } from "./conformance";

export class ScenarioFailed extends Data.TaggedError("ScenarioFailed")<{
  readonly reason: string;
  readonly detail: string;
}> {}

export class ScenarioUncheckable extends Data.TaggedError(
  "ScenarioUncheckable",
)<{
  readonly reason: UncheckableReason;
  readonly detail: string;
}> {}

export type ScenarioProblem = ScenarioFailed | ScenarioUncheckable;

const httpStatus = (code: number) =>
  `(?:\\bhttp(?:/[\\d.]+)?|\\bstatus(?: code)?|\\berror|\\bcode)[ :=]*${code}\\b|\\(${code}\\)|\\b${code} (?:unauthori[sz]ed|too many requests)`;
const unauthenticated = new RegExp(
  `not logged in|please run /login|log ?in required|authentication[_ ](?:failed|error|required)|invalid[_ ](?:x-)?api[_ ]key|oauth token (?:has )?expired|${httpStatus(401)}`,
  "iu",
);
const quota = new RegExp(
  `rate[_ -]?limit|insufficient_quota|quota (?:exceeded|exhausted)|exceeded (?:your |the )?(?:current )?quota|usage limit|too many requests|credit balance is too low|hit your limit|${httpStatus(429)}`,
  "iu",
);

export function environmentProblem(
  diagnostics: readonly string[],
): ScenarioUncheckable | undefined {
  for (const text of diagnostics) {
    if (quota.test(text))
      return new ScenarioUncheckable({ reason: "quota", detail: clip(text) });
    if (unauthenticated.test(text))
      return new ScenarioUncheckable({
        reason: "unauthenticated",
        detail: clip(text),
      });
  }
  return undefined;
}

export function failed(reason: string, detail: string) {
  return new ScenarioFailed({ reason, detail: clip(detail) });
}

export function clip(text: string) {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

export function parseVersion(output: string) {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(output)?.[1];
}
