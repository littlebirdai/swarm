import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../../..");
const WEB_BRIDGE = readFileSync(join(REPO, "apps/web/lib/desktop.ts"), "utf8");
const BRIDGE_CONTRACT = readFileSync(
  join(REPO, "packages/desktop-contract/src/bridge.d.ts"),
  "utf8",
);
const PRELOAD = readFileSync(join(REPO, "apps/desktop/preload.js"), "utf8");

function linesAfter(source: string, marker: string): string[] {
  const at = source.indexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  return source.slice(at).split("\n").slice(1);
}

function declaredByWeb(): string[] {
  const names: string[] = [];
  for (const line of linesAfter(
    BRIDGE_CONTRACT,
    "export interface CodecastDesktopBridge {",
  )) {
    if (/^\};?/.test(line)) break;
    const member = line.match(/^ {2}(\w+)\??:/);
    if (member) names.push(member[1]);
  }
  return names;
}

function removedFromSharedBridge(): string[] {
  const list = PRELOAD.match(/const SHARED_WITHOUT_A_HANDLER = \[([^\]]*)\]/);
  expect(list).not.toBeNull();
  return [...list![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function sharedBridgeMethods(): string[] {
  const require = createRequire(import.meta.url);
  const { createBridge } = require(
    join(REPO, "platform/packages/desktop/src/bridge.js"),
  );
  const ipcRenderer = {
    on() {},
    removeListener() {},
    invoke: () => Promise.resolve(),
    send() {},
    sendSync() {},
  };
  return Object.keys(createBridge({ ipcRenderer, argv: [] }));
}

function preloadOwnMethods(): string[] {
  const names: string[] = [];
  for (const line of linesAfter(
    PRELOAD,
    'exposeInMainWorld("__CODECAST_ELECTRON__", {',
  )) {
    if (/^ {2}\}\);/.test(line)) break;
    const member = line.match(/^ {4}(\w+)\s*[:,(]/);
    if (member) names.push(member[1]);
  }
  return names;
}

function exposedByPreload(): Set<string> {
  const removed = new Set(removedFromSharedBridge());
  return new Set([
    ...sharedBridgeMethods().filter((name) => !removed.has(name)),
    ...preloadOwnMethods(),
  ]);
}

describe("desktop bridge contract", () => {
  test("the web window global is the shared bridge contract", () => {
    expect(WEB_BRIDGE).toContain(
      "__CODECAST_ELECTRON__?: CodecastDesktopBridge;",
    );
    expect(WEB_BRIDGE).toContain('from "@codecast/desktop-contract/bridge"');
  });

  test("the web declares only members the desktop preload exposes", () => {
    const declared = declaredByWeb();
    expect(declared.length).toBeGreaterThan(50);
    const exposed = exposedByPreload();
    expect(declared.filter((name) => !exposed.has(name))).toEqual([]);
  });

  test("the web declares none of the shared methods the preload removes", () => {
    const declared = new Set(declaredByWeb());
    expect(
      removedFromSharedBridge().filter((name) => declared.has(name)),
    ).toEqual([]);
  });

  test("the preload exposes no close app window, call panel handback or palette new session", () => {
    const exposed = exposedByPreload();
    for (const name of [
      "closeAppWindow",
      "onCallPanelHandback",
      "paletteNewSession",
    ])
      expect(exposed.has(name)).toBe(false);
  });
});
