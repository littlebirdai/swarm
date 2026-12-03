import { describe, expect, it } from "bun:test";
import { connectionChipCopy, connectionNotice } from "../src/connection-copy";

describe("connectionNotice", () => {
  it("stays quiet when the socket is up", () => {
    expect(connectionNotice({ offline: false, online: true })).toBeNull();
    expect(connectionNotice({ offline: false, online: false })).toBeNull();
  });

  it("does not raise a card for a dropped socket while the OS is online", () => {
    expect(connectionNotice({ offline: true, online: true })).toBeNull();
  });

  it("raises Offline when the OS has no network", () => {
    const notice = connectionNotice({ offline: true, online: false });
    expect(notice?.title).toBe("Offline");
    expect(notice?.detail).toMatch(/cached/i);
  });
});

describe("connectionChipCopy", () => {
  it("is silent when we can sync", () => {
    expect(connectionChipCopy({ offline: false, online: true })).toBeNull();
  });

  it("names a dropped socket on a live network Server unreachable", () => {
    expect(connectionChipCopy({ offline: true, online: true })?.label).toBe(
      "Server unreachable",
    );
  });

  it("names a dead network Offline", () => {
    expect(connectionChipCopy({ offline: true, online: false })?.label).toBe(
      "Offline",
    );
  });
});
