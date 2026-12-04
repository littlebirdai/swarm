import { useState } from "react";
import * as Haptics from "expo-haptics";
import { useAskAnswerRoute } from "@codecast/client-hooks/use-ask-answer-route";
import { submitApprovalAnswer } from "@codecast/client-store/approval-card-actions";
import { useInboxStore } from "@codecast/client-store/inbox-store";

export function useMobileApprovalQuestion(input: {
  conversationId?: string;
  toolCallId: string;
  questions: ReadonlyArray<{ id?: string; isSecret?: boolean }>;
  open: boolean;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const { route } = useAskAnswerRoute(input);
  const card = route.kind === "card" ? route.card : undefined;
  const fields = card?.question?.questions ?? [];
  const isInteractive =
    input.open &&
    route.kind === "card" &&
    route.answerable &&
    fields.length === input.questions.length &&
    input.questions.every(
      (question, index) =>
        !question.isSecret &&
        (!question.id || question.id === fields[index]?.id),
    );
  const submit = (values: Record<string, string[]>) => {
    if (
      card &&
      submitApprovalAnswer(useInboxStore.getState(), card._id, {
        type: "answers",
        answers: values,
      })
    )
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };
  const needsSubmit =
    fields.length > 1 || fields.some((field) => field.multiple);
  const setText = (id: string, text: string) =>
    setTyped((previous) => ({ ...previous, [id]: text }));
  const handlePick = (index: number, label: string) => {
    const field = fields[index];
    if (!isInteractive || !field) return;
    if (!needsSubmit) {
      setSelected({ [field.id]: [label] });
      submit({ [field.id]: [label] });
      return;
    }
    setSelected((previous) => {
      const values = previous[field.id] ?? [];
      return {
        ...previous,
        [field.id]: field.multiple
          ? values.includes(label)
            ? values.filter((value) => value !== label)
            : [...values, label]
          : [label],
      };
    });
    if (!field.multiple) setText(field.id, "");
  };
  const values = Object.fromEntries(
    fields.map((field) => {
      const text = typed[field.id]?.trim();
      const options = selected[field.id] ?? [];
      return [
        field.id,
        text ? (field.multiple ? [...options, text] : [text]) : options,
      ];
    }),
  );
  return {
    fields,
    selected,
    typed,
    setText,
    needsSubmit,
    isInteractive,
    handlePick,
    canSubmit:
      isInteractive &&
      fields.length > 0 &&
      fields.every((field) => values[field.id]?.length),
    submitAnswers: () => submit(values),
  };
}
