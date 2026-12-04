/** A number the review leads with: how many start, how fast, how much. The label is a few words. */
export type SwitchFigure = { value: string; label: string; tone?: "warn" };

/** One fact: a short key and a value a glance takes in (a number, a name, a state). `list` names the things it covers. */
/** `act`: a press that opens where the fact is managed ("Machines…"); it never does the review's act. */
export type SwitchRow = {
  k: string;
  v: string;
  tone?: "warn" | "ok" | "bad";
  list?: string[];
  act?: { label: string; press: () => void };
};

export type SwitchLedger = {
  /** What turns on, as the control names it: "Auto-start". */
  name: string;
  /** What it turns on for: a project, a role, a pull request. */
  subject: string;
  /** The state change the header names, when it is not Off to On; null for a one-time act, which switches nothing. */
  shift?: [string, string] | null;
  /** A fact that should stop the person, drawn loudest of all: "Checks failing". */
  alert?: string;
  figures: SwitchFigure[];
  /** A handover of decisions, as two columns of short items. */
  hands?: { its: string[]; yours: string[] };
  rows: SwitchRow[];
  /** How to stop it, as a short value; absent for a one-time act (its undo is a row). */
  stop?: string;
  /** The confirm button: the act. */
  confirm: string;
  /** The back-out button, when it is not "Keep off". */
  keep?: string;
  /** Why it cannot be done from here; the confirm button is disabled and says this. */
  blocked?: string;
  /** A limit the person sets as part of the act ("A day": 5, 10, 20, No limit): the pressed option is `value`, and the
   *  figures already read it. The site applies it with the confirm (SwitchReview onPick). */
  pick?: { k: string; options: ReadonlyArray<string>; value: string };
  /** A word the person types to confirm (a team's name): the confirm stays disabled until it matches. */
  typed?: { k: string; expect: string };
};
