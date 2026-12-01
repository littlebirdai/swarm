import { expect, test } from "bun:test";
import {
  approvalElicitationUrl,
  approvalFormPublicSchema,
  validApprovalFormContent,
} from "../src/approval-form";

const form = {
  type: "object",
  required: ["count", "color"],
  properties: {
    count: { type: "integer", minimum: 1, maximum: 4, default: 3 },
    color: { type: "string", title: "Color", enum: ["red", "blue"] },
  },
};

test("R16 projects only fields and verifies the typed response", () => {
  expect(approvalFormPublicSchema(form)).toEqual({
    type: "object",
    required: ["count", "color"],
    properties: {
      count: { type: "integer", title: "count", minimum: 1, maximum: 4 },
      color: { type: "string", title: "Color", enum: ["red", "blue"] },
    },
  });
  expect(validApprovalFormContent(form, { count: 2, color: "red" })).toBe(true);
  expect(validApprovalFormContent(form, { count: 5, color: "red" })).toBe(
    false,
  );
  expect(validApprovalFormContent(form, { count: 3, color: "green" })).toBe(
    false,
  );
  expect(validApprovalFormContent(form, { count: 3 })).toBe(false);
});

test.each([
  { type: "string", format: "password" },
  { type: "string", writeOnly: true },
  { type: "string", isSecret: true },
  { type: "object" },
])("R18 refuses unsupported or secret fields %j", (field) => {
  expect(
    approvalFormPublicSchema({
      type: "object",
      properties: { answer: field },
    }),
  ).toBeUndefined();
});

test("R17 accepts ordinary URLs and refuses active or credential-bearing URLs", () => {
  expect(approvalElicitationUrl("https://example.test/consent")).toBe(
    "https://example.test/consent",
  );
  expect(approvalElicitationUrl("javascript:confirm()")).toBeUndefined();
  expect(approvalElicitationUrl("https://pass@example.test/")).toBeUndefined();
});
