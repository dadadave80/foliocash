import { z } from "zod";
import { parse } from "lossless-json";

// A duplicate key must not hide a proxy or replace the uploaded revision.
export function providerJson(stdout: string) {
  return parse(stdout, null, {
    parseNumber: (value) => (/^\d+$/.test(value) ? Number(value) : value),
    onDuplicateKey() {
      throw Error("AMBIGUOUS_PROVIDER_REPLY");
    },
  });
}

export const noErrors = {
  errors: z.never().optional(),
  error: z.never().optional(),
};
export const noCommands = {
  startCommand: z.null().optional(),
  buildCommand: z.null().optional(),
  preDeployCommand: z.tuple([]).nullish(),
  cronSchedule: z.null().optional(),
};
const regionName = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const placement = z.object({
  ...noCommands,
  ...noErrors,
  numReplicas: z.literal(1).nullish(),
  region: regionName.nullish(),
  multiRegionConfig: z
    .record(regionName, z.object({ numReplicas: z.literal(1) }).nullable())
    .nullish(),
});

// numReplicas is per region. Reconcile every available view of one service,
// without assuming that the web and worker must occupy the same region.
export function consistentPlacement(...views: z.infer<typeof placement>[]) {
  const enabled = new Set<string>();
  const disabled = new Set<string>();
  for (const view of views) {
    if (view.region) enabled.add(view.region);
    for (const [region, config] of Object.entries(view.multiRegionConfig ?? {}))
      (config === null ? disabled : enabled).add(region);
  }
  return enabled.size <= 1 && ![...enabled].some((name) => disabled.has(name));
}
