import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  routeTmuxArgs,
  sessionSocketName,
  tmuxSocketDir,
} from "./tmuxRoute.js";
import {
  clientAcceptsBracketedPaste,
  pasteTextIntoPane,
  prepareInjectedContent,
  tmuxLiteralArg,
} from "./tmuxPaste.js";

// What tmux types for one `send-keys -l` argument: its parser drops a final
// unescaped `;` (the command ends there) and turns a final `\;` into `;`
// (cmd-parse.y, cmd_parse_from_arguments; verified on tmux 3.6a).
const tmuxTypes = (arg: string) =>
  arg.endsWith("\\;")
    ? arg.slice(0, -2) + ";"
    : arg.endsWith(";")
      ? arg.slice(0, -1)
      : arg;

describe("clientAcceptsBracketedPaste", () => {
  test("enables only the clients verified with multiline tmux paste", () => {
    for (const id of ["claude", "codex", "opencode", "pi"] as const) {
      expect(clientAcceptsBracketedPaste(id)).toBe(true);
    }
    expect(clientAcceptsBracketedPaste("cursor")).toBe(false);
    expect(clientAcceptsBracketedPaste("gemini")).toBe(false);
  });

  test("uses the daemon's Claude default for an absent client type", () => {
    expect(clientAcceptsBracketedPaste(undefined)).toBe(true);
  });
});

describe("prepareInjectedContent", () => {
  test("preserves multiline formatting for bracketed paste", () => {
    expect(
      prepareInjectedContent("one\r\ntwo\r\n\nfour", { bracketed: true }),
    ).toBe("one\ntwo\n\nfour");
  });

  test("flattens multiline text for an unverified client", () => {
    expect(
      prepareInjectedContent("one\ntwo\n\nfour", { bracketed: false }),
    ).toBe("one two  four");
  });

  test("drops trailing newlines and never produces an empty paste", () => {
    expect(prepareInjectedContent("body\n\n", { bracketed: true })).toBe(
      "body",
    );
    expect(prepareInjectedContent("\r\n\n", { bracketed: true })).toBe(" ");
  });

  test("message text cannot end the bracketed paste it is wrapped in", () => {
    for (const bracketed of [true, false]) {
      expect(
        prepareInjectedContent("a\x1b[201~b\x1b[200~c", { bracketed }),
      ).toBe("abc");
      // Removing one marker must not join the pieces around it into another.
      expect(
        prepareInjectedContent("x\x1b[20\x1b[201~1~y", { bracketed }),
      ).toBe("xy");
    }
    expect(prepareInjectedContent("\x1b[201~", { bracketed: true })).toBe(" ");
  });
});

describe("tmuxLiteralArg", () => {
  test("escapes only a final semicolon, which tmux would otherwise drop", () => {
    expect(tmuxLiteralArg("abc;")).toBe("abc\\;");
    expect(tmuxLiteralArg(";")).toBe("\\;");
    expect(tmuxLiteralArg("a;b")).toBe("a;b");
    expect(tmuxLiteralArg("abc")).toBe("abc");
  });

  test("round-trips through tmux's parser, a literal backslash before the semicolon included", () => {
    for (const text of ["abc;", ";", "x\\;", "a;b", "abc", "x\\"]) {
      expect(tmuxTypes(tmuxLiteralArg(text))).toBe(text);
    }
    // Unescaped, tmux loses the character: the bug this helper closes.
    expect(tmuxTypes("abc;")).toBe("abc");
  });
});

describe("pasteTextIntoPane", () => {
  // load-buffer and delete-buffer name no target; they must reach the server
  // paste-buffer reads, or a session on its own server never gets a paste.
  test("every buffer verb reaches the target session's own server", async () => {
    const env = {
      TMUX_TMPDIR: mkdtempSync(path.join(os.tmpdir(), "tmux-paste-")),
      CODECAST_TMUX_PER_SESSION: "1",
    };
    try {
      mkdirSync(tmuxSocketDir(env), { recursive: true });
      writeFileSync(
        path.join(tmuxSocketDir(env), sessionSocketName("cc-resume-abc")),
        "",
      );
      const routed: string[][] = [];
      await pasteTextIntoPane(
        async (args) => {
          routed.push(...routeTmuxArgs(args, env));
        },
        "cc-resume-abc:0.0",
        "hello",
        true,
      );
      expect(routed.map((a) => a.slice(0, 3))).toEqual([
        ["-L", sessionSocketName("cc-resume-abc"), "load-buffer"],
        ["-L", sessionSocketName("cc-resume-abc"), "paste-buffer"],
        ["-L", sessionSocketName("cc-resume-abc"), "delete-buffer"],
      ]);
    } finally {
      rmSync(env.TMUX_TMPDIR, { recursive: true, force: true });
    }
  });

  test("uses a bracketed tmux buffer for verified clients", async () => {
    const calls: string[][] = [];
    let loadedPayload = "";
    let payloadMode = 0;
    let payloadPath = "";
    await pasteTextIntoPane(
      async (args) => {
        calls.push(args);
        if (args[0] === "load-buffer") {
          payloadPath = args[3];
          loadedPayload = readFileSync(payloadPath, "utf8");
          payloadMode = statSync(payloadPath).mode & 0o777;
        }
      },
      "%4",
      "one\ntwo",
      true,
    );

    expect(loadedPayload).toBe("one\ntwo");
    expect(payloadMode).toBe(0o600);
    expect(payloadPath).toMatch(/codecast-paste-[^/]+\/payload$/);
    expect(calls[0]?.slice(0, 2)).toEqual(["load-buffer", "-b"]);
    expect(calls[0]?.[2]).toMatch(/^cc-\d+-[0-9a-f-]{36}$/);
    expect(calls[1]).toEqual([
      "paste-buffer",
      "-p",
      "-t",
      "%4",
      "-b",
      calls[0]?.[2],
      "-d",
    ]);
    expect(calls[2]).toEqual(["delete-buffer", "-b", calls[0]?.[2]]);
  });

  test("flattens an unverified client's payload before loading the buffer", async () => {
    let loadedPayload = "";
    await pasteTextIntoPane(
      async (args) => {
        if (args[0] === "load-buffer")
          loadedPayload = readFileSync(args[3], "utf8");
      },
      "%6",
      "one\ntwo\nthree",
      false,
    );

    expect(loadedPayload).toBe("one two three");
  });

  test("escapes a final semicolon on the raw send-keys fallback", async () => {
    const calls: string[][] = [];
    await pasteTextIntoPane(
      async (args) => {
        calls.push(args);
        if (args[0] === "load-buffer")
          throw new Error("tmux buffer unavailable");
      },
      "%7",
      "run it;",
      true,
    );
    expect(calls.at(-1)).toEqual(["send-keys", "-t", "%7", "-l", "run it\\;"]);
  });

  test("flattens before raw send-keys fallback", async () => {
    const calls: string[][] = [];
    await pasteTextIntoPane(
      async (args) => {
        calls.push(args);
        if (args[0] === "load-buffer")
          throw new Error("tmux buffer unavailable");
      },
      "%7",
      "one\ntwo\nthree",
      true,
    );

    expect(calls.at(-1)).toEqual([
      "send-keys",
      "-t",
      "%7",
      "-l",
      "one two three",
    ]);
  });

  test("deletes a loaded tmux buffer when paste fails", async () => {
    const calls: string[][] = [];
    await expect(
      pasteTextIntoPane(
        async (args) => {
          calls.push(args);
          if (args[0] === "paste-buffer")
            throw new Error("target pane disappeared");
        },
        "%9",
        "sensitive\nprompt",
        true,
      ),
    ).rejects.toThrow("target pane disappeared");

    const bufferId = calls[0]?.[2];
    expect(calls.map((args) => args[0])).toEqual([
      "load-buffer",
      "paste-buffer",
      "delete-buffer",
    ]);
    expect(calls[2]).toEqual(["delete-buffer", "-b", bufferId]);
  });
});
