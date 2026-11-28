import { fence } from "./claims";
import { nonEmptyString, object, oneOf, parser, responseObject } from "./parse";
import { response } from "./response";
import { readV1 } from "./version";

const moveSourceStoppedRequest = object({
  v: readV1,
  ...fence,
  move_id: nonEmptyString,
  boot: nonEmptyString,
  runtime: nonEmptyString,
});
const moveSourceStoppedResponse = response(
  responseObject({
    v: readV1,
    status: oneOf("recorded", "duplicate", "stale"),
  }),
);

export type MoveSourceStoppedRequest = ReturnType<
  typeof moveSourceStoppedRequest
>;
export type MoveSourceStoppedResponse = ReturnType<
  typeof moveSourceStoppedResponse
>;

export const parseMoveSourceStoppedRequest = parser(moveSourceStoppedRequest);
export const parseMoveSourceStoppedResponse = parser(moveSourceStoppedResponse);
