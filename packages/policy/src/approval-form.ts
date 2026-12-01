export type ApprovalFormValue = string | number | boolean | string[];
type ScalarType = "string" | "integer" | "number" | "boolean";
type FormField = {
  id: string;
  label: string;
  type: ScalarType | "array";
  choices?: readonly string[];
  required: boolean;
  minimum?: number;
  maximum?: number;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function approvalFormFields(schema: unknown): FormField[] | undefined {
  const definition = record(schema);
  const properties = record(definition?.properties);
  if (definition?.type !== "object" || !properties) return;
  const entries = Object.entries(properties);
  if (entries.length > 32) return;
  const required = definition.required ?? [];
  if (
    !Array.isArray(required) ||
    required.some(
      (key) =>
        typeof key !== "string" ||
        !Object.prototype.hasOwnProperty.call(properties, key),
    )
  )
    return;
  const result: FormField[] = [];
  for (const [id, raw] of entries) {
    const field = record(raw);
    if (
      !field ||
      !/^[a-zA-Z0-9_.-]{1,128}$/.test(id) ||
      field.isSecret === true ||
      field.writeOnly === true ||
      field.format === "password"
    )
      return;
    const type = field.type;
    if (
      type !== "string" &&
      type !== "integer" &&
      type !== "number" &&
      type !== "boolean" &&
      type !== "array"
    )
      return;
    const items = type === "array" ? record(field.items) : undefined;
    if (type === "array" && items?.type !== "string") return;
    const choices = (items ?? field).enum;
    if (
      (type === "array" && choices === undefined) ||
      (choices !== undefined &&
        (!Array.isArray(choices) ||
          choices.length === 0 ||
          choices.length > 64 ||
          choices.some((value) => typeof value !== "string")))
    )
      return;
    const label =
      typeof field.title === "string" && field.title.trim() ? field.title : id;
    result.push({
      id,
      label,
      type,
      required: required.includes(id),
      choices,
      minimum: typeof field.minimum === "number" ? field.minimum : undefined,
      maximum: typeof field.maximum === "number" ? field.maximum : undefined,
    });
  }
  return result;
}

export function approvalFormPublicSchema(schema: unknown) {
  const fields = approvalFormFields(schema);
  if (!fields) return;
  return {
    type: "object",
    required: fields.filter(({ required }) => required).map(({ id }) => id),
    properties: Object.fromEntries(
      fields.map(({ id, label, type, choices, minimum, maximum }) => [
        id,
        {
          type,
          title: label,
          ...(choices &&
            (type === "array"
              ? { items: { type: "string", enum: choices } }
              : { enum: choices })),
          ...(minimum !== undefined && { minimum }),
          ...(maximum !== undefined && { maximum }),
        },
      ]),
    ),
  };
}

export function validApprovalFormContent(schema: unknown, content: unknown) {
  const fields = approvalFormFields(schema);
  const values = record(content);
  if (!fields || !values) return false;
  if (
    Object.keys(values).some((id) => !fields.some((field) => field.id === id))
  )
    return false;
  return fields.every((field) => {
    if (!Object.prototype.hasOwnProperty.call(values, field.id))
      return !field.required;
    const value = values[field.id];
    if (field.type === "array")
      return (
        Array.isArray(value) &&
        value.every((item) => field.choices?.includes(item)) &&
        new Set(value).size === value.length
      );
    if (field.type === "integer" || field.type === "number")
      return (
        typeof value === "number" &&
        (field.type === "integer"
          ? Number.isInteger(value)
          : Number.isFinite(value)) &&
        (field.minimum === undefined || value >= field.minimum) &&
        (field.maximum === undefined || value <= field.maximum)
      );
    if (field.choices)
      return typeof value === "string" && field.choices.includes(value);
    return typeof value === field.type;
  });
}

export function approvalElicitationUrl(input: unknown) {
  if (typeof input !== "string") return;
  try {
    const url = new URL(input);
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
    )
      return url.href;
  } catch {
    return undefined;
  }
}
