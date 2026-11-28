import { expect, test } from "bun:test";
import { movedProjectPath, pushSessionFiles } from "./move-files.js";
import type { RemoteHost } from "./session-move.js";

const host: RemoteHost = {
  address: "studio",
  user: "me",
  keyPath: "/keys/studio",
  remoteBaseDir: "/home/me/work",
};

test("a session in a subfolder lands in the same subfolder of the copied checkout", () => {
  expect(
    movedProjectPath(
      "/Users/me/src/app",
      "/Users/me/src/app/web",
      "/home/me/src/app",
    ),
  ).toBe("/home/me/src/app/web");
  expect(
    movedProjectPath(
      "/Users/me/src/app",
      "/Users/me/src/app",
      "/home/me/src/app",
    ),
  ).toBe("/home/me/src/app");
  expect(() =>
    movedProjectPath("/Users/me/src/app", "/Users/me/other", "/r"),
  ).toThrow("not inside");
});

test("the whole checkout crosses, and the copied folder comes back", async () => {
  const pushed: string[] = [];
  const remote = await pushSessionFiles(
    "/Users/me/src/app/web",
    "studio-device",
    {
      hostFor: async (device) => (device === "studio-device" ? host : null),
      rootOf: () => "/Users/me/src/app",
      push: async (target, root) => {
        expect(target).toBe(host);
        pushed.push(root);
        return { remote: "/home/me/src/app" };
      },
    },
  );
  expect(pushed).toEqual(["/Users/me/src/app"]);
  expect(remote).toBe("/home/me/src/app/web");
});

test("an unknown destination or a failed copy stops with its reason", async () => {
  const deps = {
    rootOf: (p: string) => p,
    push: async () => ({ remote: "/r", error: "rsync: connection closed" }),
  };
  await expect(
    pushSessionFiles("/a", "nowhere", { ...deps, hostFor: async () => null }),
  ).rejects.toThrow("No host is registered for device nowhere");
  await expect(
    pushSessionFiles("/a", "studio", { ...deps, hostFor: async () => host }),
  ).rejects.toThrow("rsync: connection closed");
});
