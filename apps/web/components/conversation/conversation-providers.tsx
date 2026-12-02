import type { ComponentProps, ContextType, ReactNode } from "react";
import { ReferenceScopeContext } from "../../lib/entityDisplay";
import { HighlightContext } from "../HighlightContext";
import { FilePathContext } from "../../lib/filePathLinks";
import { WorktreesProvider } from "../worktree/WorktreesContext";
import { ChangesProvider } from "../changes/ChangesContext";
import { WebBranchFeed } from "../changes/WebBranchFeed";
import {
  CastBrowserRowContext,
  ChatWakeContext,
  HostedAskingContext,
  HostedCardShownContext,
} from "../../lib/conversationBlockContexts";
import { BrowserSessionContext } from "../../hooks/useBrowserTabActions";
import { RevealAncestryCtx } from "../../lib/revealHost";
import { ImageGalleryProvider } from "../ImageGallery";
import { ReviewComposerContext } from "../reviewContext";
import { TeamProposalContext } from "../../hooks/useTeamProposals";

export interface ConversationProvidersProps {
  referenceScope: ContextType<typeof ReferenceScopeContext>;
  highlightQuery: ContextType<typeof HighlightContext>;
  filePathCtx: ContextType<typeof FilePathContext>;
  repository: ComponentProps<typeof WorktreesProvider>["repository"];
  browserRowMap: ContextType<typeof CastBrowserRowContext>;
  browserSession: ContextType<typeof BrowserSessionContext>;
  revealAncestry: ContextType<typeof RevealAncestryCtx>;
  chatWakeMap: ContextType<typeof ChatWakeContext>;
  hostedAsking: boolean;
  hostedCardShown: ContextType<typeof HostedCardShownContext>;
  galleryConversationId: ComponentProps<
    typeof ImageGalleryProvider
  >["conversationId"];
  onJumpToMessage: (messageId: string) => void;
  galleryQuotable: boolean;
  reviewComposer: ContextType<typeof ReviewComposerContext>;
  teamProposals: ContextType<typeof TeamProposalContext>;
  children: ReactNode;
}

export function ConversationProviders({
  referenceScope,
  highlightQuery,
  filePathCtx,
  repository,
  browserRowMap,
  browserSession,
  revealAncestry,
  chatWakeMap,
  hostedAsking,
  hostedCardShown,
  galleryConversationId,
  onJumpToMessage,
  galleryQuotable,
  reviewComposer,
  teamProposals,
  children,
}: ConversationProvidersProps) {
  return (
    <ReferenceScopeContext.Provider value={referenceScope}>
      <HighlightContext.Provider value={highlightQuery}>
        <FilePathContext.Provider value={filePathCtx}>
          <WorktreesProvider repository={repository}>
            <ChangesProvider repository={repository} BranchFeed={WebBranchFeed}>
              <CastBrowserRowContext.Provider value={browserRowMap}>
                <BrowserSessionContext.Provider value={browserSession}>
                  <RevealAncestryCtx.Provider value={revealAncestry}>
                    <ChatWakeContext.Provider value={chatWakeMap}>
                      <HostedAskingContext.Provider value={hostedAsking}>
                        <HostedCardShownContext.Provider
                          value={hostedCardShown}
                        >
                          <ImageGalleryProvider
                            conversationId={galleryConversationId}
                            onJumpToMessage={onJumpToMessage}
                            quotable={galleryQuotable}
                          >
                            <ReviewComposerContext.Provider
                              value={reviewComposer}
                            >
                              <TeamProposalContext.Provider
                                value={teamProposals}
                              >
                                {children}
                              </TeamProposalContext.Provider>
                            </ReviewComposerContext.Provider>
                          </ImageGalleryProvider>
                        </HostedCardShownContext.Provider>
                      </HostedAskingContext.Provider>
                    </ChatWakeContext.Provider>
                  </RevealAncestryCtx.Provider>
                </BrowserSessionContext.Provider>
              </CastBrowserRowContext.Provider>
            </ChangesProvider>
          </WorktreesProvider>
        </FilePathContext.Provider>
      </HighlightContext.Provider>
    </ReferenceScopeContext.Provider>
  );
}
