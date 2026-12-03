// Codecast's addresses that ARE credentials: a share link (/share/<token> and
// /share/<kind>/<token>), a guest's meeting link (/meet/<token>), a team
// invite (/join/<code>) and an unlisted published page (/a/<slug>). Whoever
// holds one can open the shared call, knock on the meeting or join the team,
// so none may reach PostHog, Sentry or the error sink as written. A full load
// of a share or guest page boots standalone with no analytics at all
// (src/shareBoot.tsx); these arrive from inside the app: a member following
// their own link, the referrer of the page after it, a navigation crumb.
//
// Matched only as the first segment of a path (after the host, at the start,
// or after a quote in an autocaptured element chain), so a repository file
// under a folder named "a" keeps its name. `share/[a-z]+` before bare `share`
// is the same shape isStandaloneSharePath reads, so a kind added later is
// covered without a list to keep in step; a conversation token that starts
// with letters backtracks to the bare form.
const SECRET_PATH =
  /(^|[\s"'=(]|\/\/[^/\s"'?#]+)\/(share\/[a-z]+|share|meet|join|a)\/[^/?#\s"']+/g;

/** Rewrite every secret path in a string to its shape: "/meet/k3y" to "/meet/:token". */
export function scrubSecretPaths(text: string): string {
  return text.replace(SECRET_PATH, "$1/$2/:token");
}
