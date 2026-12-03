# @codecast/desktop-contract

This package holds the policies and the bridge contract that the desktop shell
(`apps/desktop`) and the web renderer (`apps/web`) share. Both sides import the
same files, so the two sides cannot disagree.

## Runtime rules

The Electron main process and the preload run plain Node JavaScript. They do
not transpile TypeScript. Thus, every runtime file is a plain ES module
(`.mjs`), and a `.d.ts` file next to it gives its types.

- Do not import Electron, the DOM, Effect or other packages in a runtime file.
- Do not use `import.meta`.
- The shell loads these files with `require()`. Node 24 loads an ES module
  synchronously when it has no top-level `await`.
- The shell lists this package in `dependencies` as
  `file:../../packages/desktop-contract`, not as `workspace:*`. A workspace
  link points outside `apps/desktop`, and electron-builder refuses a file
  outside the app directory unless its path is in a `node_modules` directory.
  With `file:`, bun puts a copy in `node_modules/.bun`, and electron-builder
  packs it into the asar. `apps/desktop/buildFiles.test.js` checks this.
- After you change a runtime file, run `bun install` before you start the shell
  from source. This makes sure that the shell's copy is current. The web uses a
  workspace link and always reads the current files.

## Modules

| Module               | Contents                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-windows`        | The Chat and Work windows: which routes each window owns (`DESKTOP_APPS`, `appForRoute`, `sectionForRoute`) and where a navigation lands (`placeRoute`).               |
| `call-window-policy` | The voice window shapes (`CALL_SIZES`, `CALL_WINDOW_SIZES`, `LEGACY_FLOAT_SIZES`), the chrome and placement of each shape, the float corner helpers and window titles. |
| `shortcuts`          | The global shortcut defaults (`DEFAULT_SHORTCUTS`), the merge of saved shortcuts, and the overrides that the shell saves.                                              |
| `meeting-detector`   | The meeting app table, the detection setting (`MEETING_MODES`, `mergeMeetingDetect`), and the process match (`matchProcess`).                                          |
| `os-permissions`     | The permission kinds and the readiness vocabulary (`granted`, `ask`, `off`, `unknown`, `n/a`).                                                                         |
| `banner-gate`        | The rules that decide if an OS banner goes up: the focused view, the duplicate check, the cooldown per conversation and the completion grace.                          |
| `channels`           | The names of the app-defined IPC channels that go through the generic `call` and `subscribe` bridge methods.                                                           |
| `bridge`             | The `CodecastDesktopBridge` interface: the `window.__CODECAST_ELECTRON__` object that the preload exposes. Types only.                                                 |

## Older desktop builds

A desktop build that a person installed can be older than the web build that it
loads. Thus:

- Make each new bridge member optional (`?`). The web calls it through
  `bridge()` in `apps/web/lib/desktop.ts`, which returns `undefined` when the
  member is absent.
- Keep accepting the old call window sizes. An older web build sends `circles`,
  `speaker`, `tiny` and other legacy sizes. `normalizeCallWindowSize` changes
  each one to `float`. An older shell can send a legacy size back, so
  `CallWindowSizeRequest` includes them.
- `apps/web/lib/__tests__/desktop-bridge-contract.test.ts` checks that each
  bridge member is a method that the preload exposes.

## Banner gate

The shell and a browser tab use one `BannerGate`. Each side gives it two
functions:

- `shows(view, route)`: true when a focused view already shows the banner's
  target. The shell compares entities with `@platform/desktop`. A browser tab
  compares paths with `showsBannerEntity`.
- `claim(payload)`: false for a duplicate report of one event. Only the shell
  uses it, because more than one window can report the same event.
