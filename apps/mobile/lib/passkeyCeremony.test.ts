import { describe, expect, test } from "bun:test";
import {
  addPasskeyNative,
  confirmPresenceNative,
  type NativePasskeyDeps,
} from "./passkeyCeremony";

function deps(over: Partial<NativePasskeyDeps> = {}) {
  const begins: [string, string][] = [];
  const value: NativePasskeyDeps = {
    begin: async (action, target) => {
      begins.push([action, target]);
      return {
        challenge_id: "p1",
        options: { challenge: "c", rpId: "swarm.littlebird.ai" },
        grant: "g1",
      };
    },
    enroll: async () => ({
      challenge_id: "r1",
      options: { challenge: "c", rp: { id: "swarm.littlebird.ai" } },
    }),
    get: async () => ({ id: "a", rawId: "a", response: {} }),
    create: async () => ({ id: "n", rawId: "n", response: {} }),
    finishPresence: async () => ({ granted: true }),
    finishRegistration: async () => ({ id: "pk" }),
    name: "Codecast on iPhone",
    ...over,
  };
  return { value, begins };
}

describe("Codecast passkey ceremony", () => {
  test("a failed ceremony throws Codecast's words", async () => {
    const { value } = deps({
      get: () => Promise.reject({ error: "NoCredentials" }),
    });
    await expect(confirmPresenceNative("approve", "d1", value)).rejects.toThrow(
      "No Codecast passkey on this phone",
    );
    const silent = deps({ get: () => Promise.reject(undefined) });
    await expect(
      confirmPresenceNative("approve", "d1", silent.value),
    ).rejects.toThrow("Touch ID did not finish");
  });

  test("a second passkey confirms add_passkey on self first", async () => {
    const { value, begins } = deps();
    expect(await addPasskeyNative(true, value)).toBe(true);
    expect(begins).toEqual([["add_passkey", "self"]]);
  });
});
