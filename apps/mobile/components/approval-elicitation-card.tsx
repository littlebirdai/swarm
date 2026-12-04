import { useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { Text, TextInput } from "@/components/Themed";
import { themedStyles } from "@/constants/Theme";
import {
  approvalElicitationUrl,
  approvalFormFields,
  validApprovalFormContent,
  type ApprovalFormValue,
} from "@codecast/policy/approval-form";
import {
  promptAnswererLabel,
  submitApprovalAnswer,
  type ApprovalCard,
} from "@codecast/client-store/approval-card-actions";
import { useInboxStore } from "@codecast/client-store/inbox-store";

export function ApprovalElicitationCard({ card }: { card: ApprovalCard }) {
  const [values, setValues] = useState<Record<string, ApprovalFormValue>>({});
  const question = card.question;
  const fields = approvalFormFields(question?.schema);
  const url = approvalElicitationUrl(question?.url);
  if (!question || (!fields && !url)) return null;
  const disabled = !card.answerer?.can_answer || card.answer_pending;
  const canAccept = Boolean(
    url || validApprovalFormContent(question.schema, values),
  );
  const update = (id: string, value: ApprovalFormValue | undefined) =>
    setValues((current) => {
      const next = { ...current };
      if (value === undefined) delete next[id];
      else next[id] = value;
      return next;
    });
  const send = (action: "accept" | "decline") => {
    submitApprovalAnswer(useInboxStore.getState(), card._id, {
      type: "elicitation",
      action,
      ...(action === "accept" && fields ? { content: values } : {}),
    });
  };
  return (
    <View style={styles.card}>
      <Text style={styles.summary}>{question.summary}</Text>
      <Text style={styles.secondary}>{promptAnswererLabel(card.answerer)}</Text>
      {fields?.map((field) => {
        const value = values[field.id];
        const choices =
          field.choices ??
          (field.type === "boolean" ? ["true", "false"] : undefined);
        const numeric = field.type === "integer" || field.type === "number";
        return (
          <View key={field.id} style={styles.field}>
            <Text>{field.label}</Text>
            {choices ? (
              <View style={styles.actions}>
                {choices.map((choice) => {
                  const scalar =
                    field.type === "boolean" ? choice === "true" : choice;
                  const entries = Array.isArray(value) ? value : [];
                  const selected =
                    field.type === "array"
                      ? entries.includes(choice)
                      : value === scalar;
                  return (
                    <Pressable
                      key={choice}
                      accessibilityRole={
                        field.type === "array" ? "checkbox" : "radio"
                      }
                      accessibilityState={{ checked: selected, disabled }}
                      disabled={disabled}
                      onPress={() =>
                        update(
                          field.id,
                          field.type === "array"
                            ? selected
                              ? entries.filter((entry) => entry !== choice)
                              : [...entries, choice]
                            : selected
                              ? undefined
                              : scalar,
                        )
                      }
                      style={[styles.button, selected && styles.selected]}
                    >
                      <Text>
                        {field.type === "boolean"
                          ? scalar
                            ? "Yes"
                            : "No"
                          : choice}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <TextInput
                accessibilityLabel={field.label}
                editable={!disabled}
                inputMode={numeric ? "decimal" : "text"}
                style={styles.input}
                onChangeText={(text) =>
                  update(
                    field.id,
                    text === "" ? undefined : numeric ? Number(text) : text,
                  )
                }
              />
            )}
          </View>
        );
      })}
      <View style={styles.actions}>
        {url && !disabled && (
          <Pressable
            accessibilityRole="link"
            onPress={() => void Linking.openURL(url)}
            style={styles.button}
          >
            <Text>Open requested page</Text>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: disabled || !canAccept }}
          disabled={disabled || !canAccept}
          onPress={() => send("accept")}
          style={[
            styles.button,
            styles.selected,
            (disabled || !canAccept) && styles.inactive,
          ]}
        >
          <Text>Accept</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => send("decline")}
          style={[styles.button, disabled && styles.inactive]}
        >
          <Text>Decline</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = themedStyles((theme) => ({
  card: {
    gap: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.border,
  },
  summary: { fontWeight: "600" },
  secondary: { color: theme.textMuted },
  field: { gap: 4 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  input: {
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 6,
    padding: 8,
  },
  button: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.border,
  },
  selected: { borderColor: theme.blue },
  inactive: { opacity: 0.5 },
}));
