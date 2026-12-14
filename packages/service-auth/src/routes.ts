import { z } from "zod";
import {
  AddressSchema,
  HealthSchema,
  PortfolioSchema,
  PlanRequestSchema,
  PlanResponseSchema,
  BuildRequestSchema,
  BuildResponseSchema,
  GrantStatusSchema,
  MandateStatusSchema,
  AttemptsResponseSchema,
  ResearchPanelSchema,
} from "@foliocash/contracts";

const exact = {
  "GET /api/status": { kind: "status", response: HealthSchema },
  "GET /api/portfolio": { kind: "portfolio", response: PortfolioSchema },
  "POST /api/grants/starter": {
    kind: "claim",
    body: z.strictObject({}),
    response: GrantStatusSchema,
  },
  "POST /api/plans": {
    kind: "plans",
    body: PlanRequestSchema,
    response: PlanResponseSchema,
  },
  "POST /api/mandates/build": {
    kind: "build",
    body: BuildRequestSchema,
    response: BuildResponseSchema,
  },
} as const;
export function routeFor(method: string, path: string) {
  const name = method + " " + path;
  if (Object.hasOwn(exact, name)) return exact[name as keyof typeof exact];
  if (method !== "GET") return null;
  const mandate = path.match(
    /^\/api\/mandates\/([A-Za-z0-9]{32,44})(\/attempts)?$/,
  );
  if (mandate && AddressSchema.safeParse(mandate[1]).success) {
    return mandate[2]
      ? ({
          kind: "attempts",
          response: AttemptsResponseSchema,
          address: mandate[1],
        } as const)
      : ({
          kind: "mandate",
          response: MandateStatusSchema,
          address: mandate[1],
        } as const);
  }
  const match = path.match(
    /^\/api\/grants\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/,
  );
  if (match)
    return {
      kind: "grant",
      response: GrantStatusSchema,
      id: match[1],
    } as const;
  const panel = path.match(/^\/api\/research\/([012])$/);
  if (panel)
    return {
      kind: "research",
      response: ResearchPanelSchema,
      index: panel[1] === "0" ? 0 : panel[1] === "1" ? 1 : 2,
    } as const;
  return null;
}
export type ServiceRoute = NonNullable<ReturnType<typeof routeFor>>;
