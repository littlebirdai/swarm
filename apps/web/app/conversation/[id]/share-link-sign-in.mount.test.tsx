import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { useConvex } from "convex/react";
import { Route, Routes } from "react-router";
import { CONVEX_URL } from "../../../lib/localAuth";
import { mountWeb } from "../../../test-helpers/mountWeb";
import ConversationPage from "./ConversationPageClient";

const CONVERSATION = "jx7666xkcfbmvq69jv7a3g1kb18bn73m";
const path = `/conversation/${CONVERSATION}?share=link-token`;

function SignedOut() {
  const client = useConvex();
  return (
    <ConvexAuthProvider
      client={client}
      storageNamespace={CONVEX_URL}
      storage={sessionStorage}
    >
      <Routes>
        <Route path="/conversation/:id" element={<ConversationPage />} />
        <Route path="/login" element={<h1>Sign in</h1>} />
      </Routes>
    </ConvexAuthProvider>
  );
}

for (const access_level of ["denied", "shared"] as const)
  test(`a signed-out visitor on a share link signs in first and comes back to the link (${access_level})`, async () => {
    const { navigationLog } = await mountWeb(<SignedOut />, {
      path,
      setup: (backend) =>
        backend.set(api.conversationLookup.resolveConversation, {
          access_level,
          conversation_id: access_level === "shared" ? CONVERSATION : null,
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(navigationLog.at(-1)).toEqual({
      path: `/login?return_to=${encodeURIComponent(path)}`,
      action: "replace",
    });
    expect(document.querySelector("h1")?.textContent).toBe("Sign in");
  });
