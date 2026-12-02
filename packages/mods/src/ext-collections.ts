import {
  OBJECT_PREFIX_RE,
  RESERVED_OBJECT_PREFIXES,
  type ModObjectFieldType,
  type ModObjectKind,
} from "./mods";

export const EXT_COLLECTION_HOMES = [
  "workspace",
  "project",
  "conversation",
] as const;
export type ExtCollectionHome = (typeof EXT_COLLECTION_HOMES)[number];

export const EXT_FIELD_TYPES = [
  "string",
  "number",
  "bool",
  "enum",
  "url",
] as const;
export type ExtFieldType = (typeof EXT_FIELD_TYPES)[number];

export type ExtFieldDecl = { type: ExtFieldType; options?: string[] };

export type ExtCollectionDecl = {
  name: string;
  prefix: string;
  home: ExtCollectionHome;
  fields: Record<string, ExtFieldDecl>;
  index?: string[];
};

export type ExtRowKeys = { k1?: string; k2?: string; k3?: string; k4?: string };

export const EXT_MAX_INDEXED_FIELDS = 4;
export const EXT_MAX_FIELDS = 32;
export const EXT_MAX_COLLECTIONS = 32;
export const EXT_MAX_ENUM_OPTIONS = 64;
export const EXT_ENUM_OPTION_MAX_LENGTH = 128;
export const EXT_KEY_MAX_LENGTH = 512;
export const EXT_STRING_MAX_LENGTH = 4096;

const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const KEY_SLOTS = ["k1", "k2", "k3", "k4"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function extCollectionCapability(
  mode: "read" | "write",
  collection: string,
): string {
  return `${mode}:ext.${collection}`;
}

export function validateExtCollection(
  input: unknown,
):
  | { ok: true; collection: ExtCollectionDecl }
  | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(input))
    return { ok: false, errors: ["collection must be an object"] };
  const name = input.name;
  const label = typeof name === "string" ? name : "collection";
  if (typeof name !== "string" || !NAME_RE.test(name))
    errors.push(
      `${label}: name must be 1 to 40 lowercase letters, digits or underscores`,
    );
  const prefix = input.prefix;
  if (typeof prefix !== "string" || !OBJECT_PREFIX_RE.test(prefix))
    errors.push(`${label}: prefix must be 2 to 8 lowercase letters`);
  else if (RESERVED_OBJECT_PREFIXES.has(prefix))
    errors.push(`${label}: "${prefix}" is a prefix codecast already uses`);
  if (!EXT_COLLECTION_HOMES.includes(input.home as ExtCollectionHome))
    errors.push(
      `${label}: home must be one of ${EXT_COLLECTION_HOMES.join(", ")}`,
    );
  const fields: Record<string, ExtFieldDecl> = {};
  if (!isRecord(input.fields)) {
    errors.push(`${label}: fields must be an object`);
  } else {
    const entries = Object.entries(input.fields);
    if (entries.length > EXT_MAX_FIELDS)
      errors.push(`${label}: at most ${EXT_MAX_FIELDS} fields`);
    for (const [field, decl] of entries) {
      if (!NAME_RE.test(field)) {
        errors.push(`${label}: field "${field}" must be a lowercase name`);
        continue;
      }
      if (
        !isRecord(decl) ||
        !EXT_FIELD_TYPES.includes(decl.type as ExtFieldType)
      ) {
        errors.push(
          `${label}: field "${field}" must have a type of ${EXT_FIELD_TYPES.join(", ")}`,
        );
        continue;
      }
      const type = decl.type as ExtFieldType;
      if (type === "enum") {
        const options = decl.options;
        if (
          !Array.isArray(options) ||
          options.length === 0 ||
          options.length > EXT_MAX_ENUM_OPTIONS ||
          !options.every(
            (o) =>
              typeof o === "string" &&
              o.length > 0 &&
              o.length <= EXT_ENUM_OPTION_MAX_LENGTH,
          ) ||
          new Set(options).size !== options.length
        ) {
          errors.push(
            `${label}: enum field "${field}" needs 1 to ${EXT_MAX_ENUM_OPTIONS} distinct options of at most ${EXT_ENUM_OPTION_MAX_LENGTH} characters`,
          );
          continue;
        }
        fields[field] = { type, options: [...(options as string[])] };
      } else {
        if (decl.options !== undefined)
          errors.push(`${label}: only enum fields take options ("${field}")`);
        fields[field] = { type };
      }
    }
  }
  let index: string[] | undefined;
  if (input.index !== undefined) {
    if (
      !Array.isArray(input.index) ||
      !input.index.every((f) => typeof f === "string")
    ) {
      errors.push(`${label}: index must be a list of field names`);
    } else {
      index = [...(input.index as string[])];
      if (index.length > EXT_MAX_INDEXED_FIELDS)
        errors.push(
          `${label}: at most ${EXT_MAX_INDEXED_FIELDS} indexed fields (k1 to k4)`,
        );
      if (new Set(index).size !== index.length)
        errors.push(`${label}: an indexed field is listed twice`);
      for (const f of index)
        if (isRecord(input.fields) && !(f in fields))
          errors.push(`${label}: indexed field "${f}" is not a declared field`);
    }
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    collection: {
      name: name as string,
      prefix: prefix as string,
      home: input.home as ExtCollectionHome,
      fields,
      ...(index && index.length ? { index } : {}),
    },
  };
}

const OBJECT_FIELD_TYPES: Record<ModObjectFieldType, ExtFieldType> = {
  text: "string",
  markdown: "string",
  person: "string",
  ref: "string",
  date: "string",
  number: "number",
  enum: "enum",
  bool: "bool",
  url: "url",
};

export function extCollectionForObjectKind(
  kind: Pick<ModObjectKind, "prefix" | "fields">,
):
  | { ok: true; collection: ExtCollectionDecl }
  | { ok: false; errors: string[] } {
  const fields: Record<string, ExtFieldDecl> = {};
  for (const [name, field] of Object.entries(kind.fields ?? {})) {
    const type = OBJECT_FIELD_TYPES[field.type];
    fields[name] =
      type === "enum"
        ? { type, options: [...(field.options ?? [])] }
        : { type };
  }
  return validateExtCollection({
    name: kind.prefix,
    prefix: kind.prefix,
    home: "workspace",
    fields,
  });
}

export function validateExtCollections(
  input: unknown,
):
  | { ok: true; collections: ExtCollectionDecl[] }
  | { ok: false; errors: string[] } {
  if (!Array.isArray(input))
    return { ok: false, errors: ["collections must be a list"] };
  if (input.length > EXT_MAX_COLLECTIONS)
    return {
      ok: false,
      errors: [
        `an extension declares at most ${EXT_MAX_COLLECTIONS} collections`,
      ],
    };
  const errors: string[] = [];
  const collections: ExtCollectionDecl[] = [];
  const names = new Set<string>();
  const prefixes = new Set<string>();
  for (const item of input) {
    const result = validateExtCollection(item);
    if (!result.ok) {
      errors.push(...result.errors);
      continue;
    }
    const c = result.collection;
    if (names.has(c.name)) errors.push(`${c.name}: collection declared twice`);
    if (prefixes.has(c.prefix))
      errors.push(`${c.name}: prefix "${c.prefix}" declared twice`);
    names.add(c.name);
    prefixes.add(c.prefix);
    collections.push(c);
  }
  return errors.length ? { ok: false, errors } : { ok: true, collections };
}

function fieldError(
  field: string,
  decl: ExtFieldDecl,
  value: unknown,
): string | null {
  switch (decl.type) {
    case "string":
      if (typeof value !== "string") return `${field} must be a string`;
      return value.length > EXT_STRING_MAX_LENGTH
        ? `${field} must be at most ${EXT_STRING_MAX_LENGTH} characters`
        : null;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? null
        : `${field} must be a finite number`;
    case "bool":
      return typeof value === "boolean"
        ? null
        : `${field} must be true or false`;
    case "enum":
      return typeof value === "string" && decl.options?.includes(value)
        ? null
        : `${field} must be one of ${(decl.options ?? []).join(", ")}`;
    case "url": {
      if (typeof value !== "string" || value.length > EXT_STRING_MAX_LENGTH)
        return `${field} must be an http(s) or mailto link`;
      try {
        const url = new URL(value);
        return ["http:", "https:", "mailto:"].includes(url.protocol)
          ? null
          : `${field} must be an http(s) or mailto link`;
      } catch {
        return `${field} must be an http(s) or mailto link`;
      }
    }
  }
}

export function validateExtRowFields(
  collection: ExtCollectionDecl,
  fields: unknown,
):
  | { ok: true; fields: Record<string, unknown> }
  | { ok: false; error: string } {
  if (!isRecord(fields))
    return { ok: false, error: "fields must be an object" };
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(fields)) {
    const decl = Object.prototype.hasOwnProperty.call(collection.fields, field)
      ? collection.fields[field]
      : undefined;
    if (!decl) {
      const known = Object.keys(collection.fields);
      return {
        ok: false,
        error: `${collection.name} has no field "${field}"${known.length ? ` (fields: ${known.join(", ")})` : ""}`,
      };
    }
    if (value === null) {
      out[field] = null;
      continue;
    }
    const error = fieldError(field, decl, value);
    if (error) return { ok: false, error };
    out[field] = value;
  }
  return { ok: true, fields: out };
}

export function extKeyOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "string") return value.slice(0, EXT_KEY_MAX_LENGTH);
  return undefined;
}

export function projectExtRowKeys(
  collection: ExtCollectionDecl,
  fields: Record<string, unknown>,
): ExtRowKeys {
  const keys: ExtRowKeys = {};
  const index = (collection.index ?? []).slice(0, EXT_MAX_INDEXED_FIELDS);
  index.forEach((field, i) => {
    const key = extKeyOf(fields[field]);
    if (key !== undefined) keys[KEY_SLOTS[i]] = key;
  });
  return keys;
}

export function extKeySlotFor(
  collection: ExtCollectionDecl,
  field: string,
): (typeof KEY_SLOTS)[number] | null {
  const i = (collection.index ?? []).indexOf(field);
  return i >= 0 && i < EXT_MAX_INDEXED_FIELDS ? KEY_SLOTS[i] : null;
}
