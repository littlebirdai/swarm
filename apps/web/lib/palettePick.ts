// "Pick" mode for the command palette (Cmd+K).
//
// A feature that needs the user to choose a session, doc, task or plan — to
// send something to it, link it, move under it — must not grow its own list
// popover. It opens the palette with a PalettePick: the palette shows the
// title, the feature's own extra rows (e.g. "new agent session"), then the
// same recents + search groups the root palette already has, restricted to
// the allowed kinds. Choosing a target calls `onPick` and closes the palette
// — unless `notePlaceholder` is set, in which case the palette first shows a
// confirm step (chosen target, optional note, confirm button) and completes
// from there. Open it with `useInboxStore.getState().openPalette({ pick })`.

// "person" lists teammates and "role" the org roles that have a standing
// agent; a role row's id is that agent's session.
import { matchScore } from "./mentionRanking";

export type {
  PalettePickKind,
  PalettePickTarget,
  PalettePickExtra,
  PalettePickResult,
  PalettePick,
} from "../store/palette-pick-types";

type WhoOption = { key: string; label: string; hint?: string };
export type PickWhoRow<O extends WhoOption> = {
  kind: "person" | "role";
  id: string;
  o: O;
};

/** The person and role rows of a pick: teammates by user id, roles by their
 *  standing agent's session (a role with none has no row), less the viewer
 *  and the caller's exclusions, matched against the query. */
export function pickWhoRows<O extends WhoOption>(opts: {
  people: readonly O[] | null;
  roles: readonly O[] | null;
  standing: ReadonlyMap<string, string | undefined>;
  skip: ReadonlySet<string>;
  query: string;
}): PickWhoRow<O>[] {
  const q = opts.query.trim().toLowerCase();
  const rows: PickWhoRow<O>[] = [
    ...(opts.people ?? []).map((o) => ({
      kind: "person" as const,
      id: String(o.key),
      o,
    })),
    ...(opts.roles ?? []).map((o) => ({
      kind: "role" as const,
      id: opts.standing.get(String(o.key)) ?? "",
      o,
    })),
  ];
  return rows
    .filter(
      (r) =>
        r.id &&
        !opts.skip.has(r.id) &&
        matchScore(`${r.o.label} ${r.o.hint ?? ""}`, q) !== Infinity,
    )
    .slice(0, 12);
}
