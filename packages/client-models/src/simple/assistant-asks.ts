// What the hosted assistant promises someone new, worded once for every way
// in: the marketing home page, signup and /welcome's sign in. Mail and
// calendar are promised only where this deployment can connect them through
// Whisk (whisk.connectAvailable); elsewhere the words say what works today.
// Light on purpose: the public pages import it, so it reaches neither the
// store nor the lane's model.
import { askFirstFor } from "./ask-first";

export type ConnectAvailability = {
  /** The deployment's answer; undefined until it has given one. */
  available: boolean | undefined;
  /** No answer within the deadline (still asking in the background): a
   *  screen stops waiting and offers nothing that needs a yes. */
  failed: boolean;
};

/** How long a gate question may go unanswered before a screen stops waiting
 *  for it. */
export const GATE_DEADLINE_MS = 4000;
/** Said while no provider can serve a turn. Nothing queues meanwhile, so it
 *  promises no answer later; the server probes the provider and this clears
 *  by itself once it serves again (assistant/incidents.ts probe). */
export const THINKING_DOWN =
  "I'm having trouble thinking right now. Try again in a few minutes.";

/** The asks the lane suggests, worded once for home and /welcome. */
export const ASKS = {
  week: "Look through my email and calendar and tell me what needs me this week",
  replies: "What needs a reply from me this week?",
  overnight: "Every weekday at 8, tell me what came in overnight that matters",
  calendarWeek: "What's on my calendar this week, and when am I free?",
  focus: "Find a free hour for me to focus this week",
  morning: "Every weekday at 8, tell me what's on today",
  planWeek: "Help me plan my week. Ask me what's on my plate first.",
  sayNo: "Write a kind note declining a friend's dinner invitation",
  compare: "Compare the three best rated robot vacuums for a small apartment",
  // An ask that carries its own assumptions, so the first answer is a plan
  // rather than a list of questions back.
  trip: "Plan a relaxed weekend away for two next month, a short drive from home, about $800 all in",
  mondays: "Every Monday at 9, remind me to plan the week",
} as const;

/** The assistant's one line of promise as a headline: /welcome's sign in and
 *  the marketing page's section for people who do not write code. */
export const ASSISTANT_HEADLINE = "An assistant for the busywork.";

/** The one line under the sign in heading, in the assistant's own voice and
 *  ending on the same promise the lane makes. */
export function assistantPromise(mail: boolean): string {
  return mail
    ? `I read your mail, find time on your calendar and handle the follow-ups. ${askFirstFor({ send_mail: true, calendar: true })}`
    : `I draft notes, compare options, keep your lists and run routines. ${askFirstFor(null)}`;
}

/** What happens to the person's data, said beside the promise on every door
 *  (the marketing section, /welcome's sign in, the pricing door) and linked
 *  to /privacy, whose "No AI training" line it repeats. Mail is named only
 *  where it can be connected. */
export function assistantPrivacy(mail: boolean): string {
  return mail
    ? "Your mail is read only when you ask. Nothing is sent, and no site you didn't name is opened, without your OK. Your data never trains AI models."
    : "Nothing is sent or changed, and no site you didn't name is opened, without your OK. Your data never trains AI models.";
}

/** What the plans count, said once under them: a request is one ask and its answer. */
export const REQUEST_MEANS =
  "A request is one thing you ask and the answer you get back.";

/** Said on the first ask where mail cannot be connected yet, so the gap reads as planned. */
export const MAIL_COMING = "Mail and calendar are coming soon.";
