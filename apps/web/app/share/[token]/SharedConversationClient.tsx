import { useConvexAuth, useQuery } from "convex/react";
import { useAuthGate } from "@platform/auth/web";
import { api } from "@codecast/convex/convex/_generated/api";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { useMountEffect } from "../../../hooks/useMountEffect";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useLocalAuth } from "../../../lib/localAuth";
import { setShareTokenScope } from "../../../lib/shareTokenScope";

function Redirecting() {
  return (
    <main className="h-screen flex flex-col bg-sol-bg items-center justify-center">
      <div className="text-sol-text">Redirecting...</div>
    </main>
  );
}

function SignInFirst() {
  const router = useRouter();
  const [returnTo] = useState(
    () => `${window.location.pathname}${window.location.hash}`,
  );
  useMountEffect(() => {
    router.replace(`/login?return_to=${encodeURIComponent(returnTo)}`);
  });
  return <Redirecting />;
}

export default function SharedConversationClient() {
  const authGate = useAuthGate(useLocalAuth);
  if (authGate === "guest") return <SignInFirst />;
  if (authGate === "loading") return <Redirecting />;
  return <SignedInShare />;
}

function SignedInShare() {
  const params = useParams();
  const token = params.token as string;
  const router = useRouter();

  const { isAuthenticated } = useConvexAuth();
  const conversation = useQuery(
    api.conversationSharing.getSharedConversationMeta,
    isAuthenticated ? { share_token: token } : "skip",
  );
  const conversationId = conversation?.conversation_id;

  useWatchEffect(() => {
    if (conversationId) {
      // Carry the token through the redirect: the conversation page (and every
      // id-keyed query under it) must PRESENT it — the server no longer grants
      // "shared" access on the token's mere existence (issue #27).
      setShareTokenScope(conversationId, token);
      // Keep the #msg- anchor (bookmark deep links) alongside the token.
      router.replace(
        `/conversation/${conversationId}?share=${encodeURIComponent(token)}${window.location.hash}`,
      );
    }
  }, [conversationId, router, token]);

  if (conversation === null) {
    return (
      <main className="h-screen flex flex-col bg-sol-bg items-center justify-center">
        <div className="text-center max-w-md px-4">
          <svg
            className="w-16 h-16 mx-auto mb-4 text-sol-text-dim"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
            />
          </svg>
          <h1 className="text-xl text-sol-text mb-2">Invalid Link</h1>
          <p className="text-sol-text-muted text-sm">
            This share link is invalid or the conversation has been made
            private.
          </p>
        </div>
      </main>
    );
  }

  return <Redirecting />;
}
