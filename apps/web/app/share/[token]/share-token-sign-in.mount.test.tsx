import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { useConvex } from "convex/react";
import { Route, Routes } from "react-router";
import { CONVEX_URL } from "../../../lib/localAuth";
import { webBuilders } from "../../../test-helpers/builders";
import { mountWeb } from "../../../test-helpers/mountWeb";
import SharedConversationClient from "./SharedConversationClient";

const path = "/share/link-token";
const session = webBuilders(
  "share-token-sign-in.mount.test.tsx",
).conversation.build();
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function SignedOut() {
  const client = useConvex();
  return (
    <ConvexAuthProvider
      client={client}
      storageNamespace={CONVEX_URL}
      storage={sessionStorage}
    >
      <Routes>
        <Route path="/share/:token" element={<SharedConversationClient />} />
        <Route path="/login" element={<h1>Sign in</h1>} />
      </Routes>
    </ConvexAuthProvider>
  );
}

test("a signed-out visitor on /share/<token> signs in first and comes back to the link", async () => {
  const { navigationLog } = await mountWeb(<SignedOut />, { path });
  await settle();
  expect(navigationLog.at(-1)).toEqual({
    path: `/login?return_to=${encodeURIComponent(path)}`,
    action: "replace",
  });
  expect(document.querySelector("h1")?.textContent).toBe("Sign in");
});

test("a signed-in viewer goes on to the session with the token", async () => {
  const { navigationLog } = await mountWeb(<SharedConversationClient />, {
    path,
    route: "/share/:token",
    authenticated: true,
    setup: (backend) =>
      backend.set(api.conversationSharing.getSharedConversationMeta, {
        title: "Session",
        description: "",
        author: null,
        message_count: 0,
        conversation_id: session._id,
      }),
  });
  await settle();
  expect(navigationLog.at(-1)?.path).toBe(
    `/conversation/${session._id}?share=link-token`,
  );
});
