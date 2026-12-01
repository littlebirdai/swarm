import {
  parseClaimResponse,
  parseDeliverySettleResponse,
  parseDeliveryStartResponse,
  parsePermitsNextResponse,
  parseReleaseResponse,
  parseRenewResponse,
  type ClaimRequest,
  type DeliveryStartRequest,
  type EdgeParseResult,
  type PermitsNextRequest,
} from "@codecast/edge-contract";
import { boot, machine, setupRunLease } from "./run-lease.testkit";

const responseParsers = {
  claim: parseClaimResponse,
  renew: parseRenewResponse,
  release: parseReleaseResponse,
  "permits.next": parsePermitsNextResponse,
  "delivery.start": parseDeliveryStartResponse,
  "delivery.settle": parseDeliverySettleResponse,
};
type Verb = keyof typeof responseParsers;
type ResponseValue<V extends Verb> = Extract<
  ReturnType<(typeof responseParsers)[V]>,
  { ok: true }
>["value"];
const parsers: {
  [V in Verb]: (value: unknown) => EdgeParseResult<ResponseValue<V>>;
} = responseParsers;

export async function edgeDeliveryFixture() {
  const setup = await setupRunLease();
  const post = (verb: Verb, body: unknown, token = setup.bearer) =>
    setup.t.fetch(`/edge/v1/${verb}`, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    });
  const call = async <V extends Verb>(
    verb: V,
    body: unknown,
    token?: string,
  ) => {
    const response = await post(verb, body, token);
    const json: unknown = await response.json();
    const parsed = parsers[verb](json);
    if (!parsed.ok) throw parsed.error;
    return parsed.value;
  };
  const claimBody: ClaimRequest = {
    v: 1,
    session: setup.conversation,
    machine,
    boot,
    claim_id: "http-claim",
  };
  const grant = async () => {
    const response = await call("claim", claimBody);
    if (response.status !== "granted") throw new Error("Expected a grant");
    return {
      v: response.v,
      session: response.session,
      run: response.run,
      fencing_token: response.fencing_token,
    };
  };
  const permit = async (
    fence: PermitsNextRequest,
  ): Promise<DeliveryStartRequest> => {
    const response = await call("permits.next", fence);
    if (response.status !== "permit") throw new Error("Expected a permit");
    const { delivery_id, attempt_id, seq, intent, sender } = response;
    return { ...fence, delivery_id, attempt_id, seq, intent, sender };
  };
  return { ...setup, post, call, claimBody, grant, permit };
}
