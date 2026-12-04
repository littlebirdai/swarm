// The one-glyph rule for a session on the phone, the same rule as the web's
// SessionGlyph: a personified row wears its face; a row nobody personified
// keeps whatever mark the surface drew before (an agent brand, a chip, or
// nothing). Every mobile surface that shows a session calls this rather than
// deciding for itself.
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import {
  sessionIdentity,
  type IdentityRow,
} from "@codecast/client-models/session-identity";
import { useIdentityPrefs } from "@codecast/client-hooks/use-identity-prefs";
import { MobileSessionFace } from "./MobileSessionFace";

export function MobileIdentityFace({
  row,
  size = 18,
  style,
  fallback = null,
  badge,
}: {
  row: IdentityRow | null | undefined;
  size?: number;
  style?: StyleProp<ViewStyle>;
  /** What this surface drew before characters existed. */
  fallback?: ReactNode;
  badge?: ReactNode;
}) {
  const prefs = useIdentityPrefs();
  if (!row || sessionIdentity(row, prefs).kind === "plain")
    return <>{fallback}</>;
  return (
    <MobileSessionFace row={row} size={size} style={style} badge={badge} />
  );
}
