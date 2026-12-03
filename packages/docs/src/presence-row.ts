export type PresenceAnchor = { message_id: string; offset: number };

export type PresenceRow = {
  user_id: string;
  user_name: string;
  user_color: string;
  user_image?: string;
  draft_text?: string;
  /** compose: rows only. Their caret in the shared draft; present only while their box is in it and focused. */
  cursor_pos?: number;
  /** compose: rows only. Their box has joined the shared draft, focused or not. */
  in_draft?: boolean;
  /** compose: rows only. Whether this person may send into the session; false makes their draft a suggestion. */
  can_send?: boolean;
  /** compose: rows only. Where this person is reading the transcript. */
  anchor?: PresenceAnchor;
  /** compose: rows only. When the anchor last moved; the heartbeat does not touch it. */
  anchor_at?: number;
  /** compose: rows only. Others' drafts this person just sent as parts of one joint turn. */
  claims?: Array<{
    user_id: string;
    text: string;
    at: number;
    how?: string;
    seq?: number;
  }>;
};
