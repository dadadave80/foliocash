import { handleWebRequest } from "../../../lib/server/handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return handleWebRequest(request);
}
export async function POST(request: Request) {
  return handleWebRequest(request);
}
