import { useId, useState } from "react";
import {
  approvalElicitationUrl,
  approvalFormFields,
  validApprovalFormContent,
  type ApprovalFormValue,
} from "@codecast/policy/approval-form";
import { useInboxStore } from "../../store/inboxStore";
import {
  promptAnswererLabel,
  submitApprovalAnswer,
  type ApprovalCard,
} from "../../store/approval-card-actions";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function ElicitationCard({ card }: { card: ApprovalCard }) {
  const [values, setValues] = useState<Record<string, ApprovalFormValue>>({});
  const id = useId();
  const question = card.question;
  const fields = approvalFormFields(question?.schema);
  const url = approvalElicitationUrl(question?.url);
  if (!question || (!fields && !url)) return null;
  const disabled = !card.answerer?.can_answer || card.answer_pending;
  const canAccept = url || validApprovalFormContent(question.schema, values);
  const update = (name: string, value: ApprovalFormValue | undefined) => {
    setValues((current) => {
      const next = { ...current };
      if (value === undefined) delete next[name];
      else next[name] = value;
      return next;
    });
  };
  const send = (action: "accept" | "decline") => {
    submitApprovalAnswer(useInboxStore.getState(), card._id, {
      type: "elicitation",
      action,
      ...(action === "accept" && fields ? { content: values } : {}),
    });
  };
  return (
    <form
      aria-labelledby={id}
      className="my-1 rounded-control border border-sol-border px-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (canAccept && !disabled) send("accept");
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <strong id={id}>{question.summary}</strong>
        <span className="text-meta text-sol-text-muted">
          {promptAnswererLabel(card.answerer)}
        </span>
      </div>
      <fieldset disabled={disabled} className="my-2 flex flex-col gap-2">
        {fields?.map((field) => {
          const value = values[field.id];
          if (field.type === "array") {
            const selected = Array.isArray(value) ? value : [];
            return (
              <fieldset key={field.id} className="flex flex-wrap gap-2">
                <legend>{field.label}</legend>
                {field.choices?.map((choice) => (
                  <label key={choice} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selected.includes(choice)}
                      onChange={({ target }) =>
                        update(
                          field.id,
                          target.checked
                            ? [...selected, choice]
                            : selected.filter((option) => option !== choice),
                        )
                      }
                    />
                    {choice}
                  </label>
                ))}
              </fieldset>
            );
          }
          const numeric = field.type === "number" || field.type === "integer";
          return (
            <label
              key={field.id}
              className="flex items-center justify-between gap-3"
            >
              {field.label}
              {field.choices || field.type === "boolean" ? (
                <select
                  className="rounded-control border border-sol-border bg-sol-bg px-2 py-1"
                  value={value === undefined ? "" : String(value)}
                  required={field.required}
                  onChange={({ target }) =>
                    update(
                      field.id,
                      target.value === ""
                        ? undefined
                        : field.type === "boolean"
                          ? target.value === "true"
                          : target.value,
                    )
                  }
                >
                  <option value="">Select</option>
                  {(field.choices ?? ["true", "false"]).map((choice) => (
                    <option key={choice} value={choice}>
                      {field.type === "boolean"
                        ? choice === "true"
                          ? "Yes"
                          : "No"
                        : choice}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  type={numeric ? "number" : "text"}
                  value={
                    typeof value === "string" || typeof value === "number"
                      ? value
                      : ""
                  }
                  required={field.required}
                  min={field.minimum}
                  max={field.maximum}
                  step={field.type === "integer" ? 1 : "any"}
                  className="w-52"
                  onChange={({ target }) =>
                    update(
                      field.id,
                      target.value === ""
                        ? undefined
                        : numeric
                          ? target.valueAsNumber
                          : target.value,
                    )
                  }
                />
              )}
            </label>
          );
        })}
        <div className="flex flex-wrap items-center gap-2">
          {url && !disabled && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="text-sol-blue underline"
            >
              Open requested page
            </a>
          )}
          <Button type="submit" size="sm" disabled={!canAccept}>
            Accept
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => send("decline")}
          >
            Decline
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
