import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { mountWeb } from "../../../test-helpers/mountWeb";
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

test("an object listed without its body reads the body from the object itself", async () => {
  const asked: unknown[] = [];
  const mounted = await mountWeb(<ObjectPage id="bug-1" />, {
    setup: (backend) => {
      useInboxStore.setState({
        currentUser: { _id: "u1", name: "Me" },
        mods: {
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
        },
        extRows: { [ROW_ID]: listed },
      } as any);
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
