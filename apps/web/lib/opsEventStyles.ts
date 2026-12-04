import {
  registerExternalEventStyles,
  type ExternalEventStyle,
} from "./externalEvents";

// Feed styles for a product's transitions (docs/architecture/external-data.md
// X3, X10). The kinds are the trigger names a transition fires
// (packages/ingest/src/ingest transitionTriggerEvent), or the bare transition when it
// fires none. Red is reserved for what needs a person; a recovery is green.
// `deploy` keeps the git table's style, so a product's deploy and `swarm ship
// mark` read as the same moment. Imported once from App.tsx.
export const OPS_EVENT_STYLES: Record<string, ExternalEventStyle> = {
  error_new: { icon: "bug", accent: "red", verb: "new error" },
  error_regressed: { icon: "rotate-ccw", accent: "red", verb: "regressed" },
  error_spike: { icon: "flame", accent: "orange", verb: "spiked" },
  job_failed: { icon: "workflow", accent: "red", verb: "job failed" },
  check_failed: { icon: "shield-alert", accent: "red", verb: "check failed" },
  check_recovered: {
    icon: "heart-pulse",
    accent: "green",
    verb: "check recovered",
  },
  metric_alert: { icon: "gauge", accent: "orange", verb: "crossed its line" },
  metric_recovered: {
    icon: "gauge",
    accent: "green",
    verb: "back inside its line",
  },
  resolved: { icon: "circle-check", accent: "violet", verb: "resolved" },
  new: { icon: "alert-octagon", accent: "yellow", verb: "new" },
  regressed: { icon: "rotate-ccw", accent: "yellow", verb: "regressed" },
  spike: { icon: "activity", accent: "orange", verb: "spiked" },
};

registerExternalEventStyles(OPS_EVENT_STYLES);
