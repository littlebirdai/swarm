import { expect, test } from "bun:test";
import { act } from "react";
import { mountWeb } from "../test-helpers/mountWeb";
import { useInboxStore } from "../store/inboxStore";
import { StatusNoticeStack } from "./StatusNoticeStack";
import { StorageHealthBanner } from "./StorageHealthBanner";

test("the journal notice takes precedence and only the cache notice offers Reload", async () => {
  const web = await mountWeb(
    <>
      <StorageHealthBanner />
      <StatusNoticeStack />
    </>,
  );
  try {
    const body = web.dom.window.document.body;
    const reload = () =>
      Array.from(body.querySelectorAll("button")).find(
        (button) => button.textContent === "Reload",
      );

    await act(async () => {
      useInboxStore.setState({
        journalError: "idbUnavailable",
        cacheError: "schemaNewer",
      });
    });
    expect(body.textContent).toContain(
      "A save failed. Unsent changes are kept until you close this tab.",
    );
    expect(reload()).toBeUndefined();

    await act(async () => {
      useInboxStore.setState({ journalError: null });
    });
    expect(body.textContent).toContain("Codecast was updated in another tab.");
    expect(reload()).toBeDefined();

    await act(async () => {
      useInboxStore.setState({ cacheError: null });
    });
    expect(reload()).toBeUndefined();
  } finally {
    await web.close();
  }
});
