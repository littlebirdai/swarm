let nextOwner = 0;

export function newScopeViewOwner(): string {
  nextOwner += 1;
  return `view-${nextOwner}`;
}
