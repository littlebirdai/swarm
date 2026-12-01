import { useFocusEffect } from "expo-router";
import { createFocusedScopeViewHooks } from "./focused-scope-view";

export const {
  useFocusedScopeViewTarget,
  useFocusedScopeViewTargets,
  useFocusedChatScopeViewTarget,
} = createFocusedScopeViewHooks(useFocusEffect);
