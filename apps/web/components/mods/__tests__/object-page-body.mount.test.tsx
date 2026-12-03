import { expect, test } from "bun:test";
import { act } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { mountWeb } from "../../../test-helpers/mountWeb";
import { pending } from "../../../test-helpers/testConvex";
import { waitForDom } from "../../../test-helpers/waitForDom";
import { useInboxStore } from "../../../store/inboxStore";
import { ObjectPage } from "../ObjectPage";

const ROW_ID = "k".repeat(32);

const listed = {
  _id: ROW_ID,
  user_id: "u1",
  workspace: "user:u1",
  extension_id: "bug-desk",
  collection: "bug",
  short_id: "bug-1",
  prefix: "bug",
  title: "First bug",
  status: "triage",
  fields: {},
  updated_at: 2,
  created_at: 1,
};

const bugDesk = {
  m1: {
    _id: "m1",
    name: "bug-desk",
    title: "Bug Desk",
    is_mine: true,
    enabled: true,
    code: "",
    rev: 1,
    version: 0,
    updated_at: 1,
    manifest: {
      name: "bug-desk",
      objects: [
        {
          prefix: "bug",
          title: "Bug",
          plural: "Bugs",
          statuses: ["triage", "open", "fixed"],
          fields: {},
        },
      ],
    },
  },
};

const seed = () =>
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    mods: bugDesk,
    extRows: { [ROW_ID]: listed },
  } as any);

const buttonNamed = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find(
    (button) => button.textContent === label,
  );

test("an object listed without its body reads the body from the object itself", async () => {
  const asked: unknown[] = [];
  const mounted = await mountWeb(<ObjectPage id="bug-1" />, {
    setup: (backend) => {
      seed();
      backend.set(api.extRows.getRow, (args: unknown) => {
        asked.push(args);
        return { ...listed, body: "Steps to reproduce the crash" } as never;
      });
    },
  });
  await waitForDom(
    mounted.container,
    () =>
      !!mounted.container.textContent?.includes("Steps to reproduce the crash"),
  );
  expect(asked).toContainEqual({ id: ROW_ID });
  await mounted.close();
});

test("notes cannot be edited while the body is still loading", async () => {
  const mounted = await mountWeb(<ObjectPage id="bug-1" />, {
    setup: (backend) => {
      seed();
      backend.set(api.extRows.getRow, pending);
    },
  });
  await waitForDom(
    mounted.container,
    () => !!mounted.container.textContent?.includes("Loading notes…"),
  );
  expect(mounted.container.textContent).not.toContain("Add notes in markdown…");
  const edit = buttonNamed(mounted.container, "Edit");
  expect(edit?.disabled).toBe(true);
  await act(async () => edit?.click());
  expect(mounted.container.querySelector("textarea")).toBeNull();
  await act(async () =>
    mounted.backend.set(api.extRows.getRow, {
      ...listed,
      body: "Server notes",
    } as never),
  );
  await waitForDom(
    mounted.container,
    () => !!mounted.container.textContent?.includes("Server notes"),
  );
  expect(buttonNamed(mounted.container, "Edit")?.disabled).toBe(false);
  await mounted.close();
});

test("saved notes stay on screen when the list echo arrives without the body", async () => {
  let serverBody = "Old notes";
  const mounted = await mountWeb(<ObjectPage id="bug-1" />, {
    dispatch: true,
    setup: (backend) => {
      seed();
      backend.mutation(api.dispatch.dispatch, null);
      backend.set(
        api.extRows.getRow,
        () => ({ ...listed, body: serverBody }) as never,
      );
    },
  });
  await waitForDom(
    mounted.container,
    () => !!mounted.container.textContent?.includes("Old notes"),
  );
  await act(async () =>
    useInboxStore.getState().updateModObject(ROW_ID, { body: "New notes" }),
  );
  expect(mounted.container.textContent).toContain("New notes");
  serverBody = "New notes";
  await act(async () =>
    mounted.backend.set(
      api.extRows.getRow,
      () => ({ ...listed, body: serverBody }) as never,
    ),
  );
  const seen: string[] = [];
  const observer = new mounted.dom.window.MutationObserver(() =>
    seen.push(mounted.container.textContent ?? ""),
  );
  observer.observe(mounted.container, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  await act(async () =>
    useInboxStore.setState({
      extRows: { [ROW_ID]: { ...listed, updated_at: 3 } },
    } as any),
  );
  await act(async () => Bun.sleep(50));
  observer.disconnect();
  expect(mounted.container.textContent).toContain("New notes");
  expect(seen.filter((text) => !text.includes("New notes"))).toEqual([]);
  await mounted.close();
});
