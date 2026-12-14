import { z } from "zod";
import {
  CreateMandateParamsSchema,
  DevnetConfigSchema,
  type DevnetConfig,
  type MandateTerms,
} from "@foliocash/contracts";
import { ensure, operationNonce } from "./draft";
import { recipientWallet } from "./owner/recipient";

const Schema = z.strictObject({
  config: DevnetConfigSchema,
  params: CreateMandateParamsSchema,
});
export type Review = z.infer<typeof Schema>;
const storageKey = "foliocash.review";
export function prepareReview(
  owner: string,
  config: DevnetConfig,
  terms: MandateTerms,
  selected: string | null = null,
) {
  const review = Schema.parse({
    config,
    params: {
      owner,
      recipient: recipientWallet(owner, config, selected),
      planner: config.planner,
      terms,
      nonceHex: operationNonce(),
    },
  });
  sessionStorage.setItem(storageKey, JSON.stringify(review));
}
export function clearReview() {
  sessionStorage.removeItem(storageKey);
}
export function readReview(owner: string): Review {
  const raw = sessionStorage.getItem(storageKey);
  const parsed = raw && Schema.safeParse(JSON.parse(raw));
  ensure(
    parsed &&
      parsed.success &&
      parsed.data.params.owner === owner &&
      parsed.data.params.planner === parsed.data.config.planner,
    "There is no pending review for this wallet. Start by comparing plans.",
  );
  const { params, config } = parsed.data;
  if (params.recipient !== owner)
    recipientWallet(owner, config, params.recipient);
  return parsed.data;
}
