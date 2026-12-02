"use node";

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { verifySamlResponse } from "./lib/sso/saml-response.rules";

export const verifyResponse = internalAction({
  args: { saml_response: v.string(), certs: v.array(v.string()) },
  handler: async (_ctx, args) =>
    verifySamlResponse(args.saml_response, args.certs),
});
