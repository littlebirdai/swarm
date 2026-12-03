export type PalettePickKind =
  | "session"
  | "doc"
  | "task"
  | "plan"
  | "channel"
  | "person"
  | "role";

export type PalettePickTarget =
  | { kind: PalettePickKind; id: string; label: string }
  // Offered only when kinds includes "channel": a teammate with no DM room
  // yet. The caller opens the DM (openDmChannel) with this member id.
  | { kind: "person"; id: string; label: string }
  // One of the caller's extra rows.
  | { kind: "extra"; key: string };

export type PalettePickExtra = {
  key: string;
  label: string;
  description?: string;
  icon?: "sparkles" | "doc" | "slack";
  // Highlight as the promoted default (first row, accent styling).
  primary?: boolean;
  // The row is only offered once the search box has text (e.g. "use what I
  // typed as a Slack channel id").
  needsQuery?: boolean;
};

export type PalettePickResult = {
  // Text from the optional note field, trimmed; undefined when empty.
  note?: string;
  // The search box text at the moment of the pick, trimmed.
  query: string;
  // Images from the confirm-step composer. Chat sends attach them; other
  // pickers ignore them.
  attachments?: Array<{
    storage_id: string;
    mime?: string;
    name?: string;
    width?: number;
    height?: number;
  }>;
};

export type PalettePick = {
  title: string;
  preview?: { title: string; text?: string; url: string };
  kinds: PalettePickKind[];
  // Ids of people and role sessions to leave out (already there).
  exclude?: string[];
  extras?: PalettePickExtra[];
  // Collect an optional note. With this set, picking becomes two steps:
  // choose a target from the list, then a confirm view shows the chosen
  // target, the same composer the chat box uses (mentions, image paste,
  // auto-grow), and a confirm button. Without it, picking completes immediately.
  notePlaceholder?: string;
  // Label for the confirm button in the two-step flow. Defaults to "Send".
  confirmLabel?: string;
  // One on/off choice that rides along with the pick, shown as a switch beside
  // the title (e.g. an agent joining a call with or without its video avatar).
  // The caller holds the value; the switch reports each change.
  toggle?: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
  };
  onPick: (target: PalettePickTarget, result: PalettePickResult) => void;
};
