import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { expect, test } from "bun:test";
import { ConvexProviderWithAuth, useConvex } from "convex/react";
import { Route, Routes } from "react-router";
import { AUTH_JWT_STORAGE_KEY, CONVEX_URL } from "../../../lib/localAuth";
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
    const asked: unknown[] = [];
    const { navigationLog } = await mountWeb(<SignedOut />, {
      path,
      setup: (backend) =>
        backend.set(api.conversationLookup.resolveConversation, (args) => {
          asked.push(args);
          return {
            access_level,
            conversation_id: access_level === "shared" ? CONVERSATION : null,
          };
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked).toEqual([]);
    expect(navigationLog.at(-1)).toEqual({
      path: `/login?return_to=${encodeURIComponent(path)}`,
      action: "replace",
    });
    expect(document.querySelector("h1")?.textContent).toBe("Sign in");
  });

const unconfirmed = {
  isLoading: true,
  isAuthenticated: false,
  fetchAccessToken: async () => null,
};

function TokenNotConfirmed() {
  const client = useConvex();
  return (
    <ConvexProviderWithAuth client={client} useAuth={() => unconfirmed}>
      <Routes>
        <Route path="/conversation/:id" element={<ConversationPage />} />
      </Routes>
    </ConvexProviderWithAuth>
  );
}

test("a stored token waits for the server to confirm it before the share link is resolved", async () => {
  const asked: unknown[] = [];
  const { container } = await mountWeb(<TokenNotConfirmed />, {
    path,
    setup: (backend) => {
      localStorage.setItem(AUTH_JWT_STORAGE_KEY, "stored.jwt.token");
      backend.set(api.conversationLookup.resolveConversation, (args) => {
        asked.push(args);
        return { access_level: "denied" as const, conversation_id: null };
      });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(asked).toEqual([]);
  expect(container.textContent).not.toContain("isn't available");
});
