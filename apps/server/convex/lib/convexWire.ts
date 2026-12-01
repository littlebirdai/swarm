import { convexToJson, type Value } from "convex/values";
const encoder = new TextEncoder();

export function wireBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(convexToJson(value as Value))).length;
}
