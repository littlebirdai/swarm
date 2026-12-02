export function myUserId(state: any): string | null {
  return state.currentUser?._id?.toString?.() ?? null;
}

export function bridgeUserId(state: any): string | null {
  return myUserId(state);
}
