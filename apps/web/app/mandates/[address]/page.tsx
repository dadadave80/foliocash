import { MandateProgress } from "../../../components/MandateProgress";
export const metadata = { title: "Mandate progress" };
export default async function Page({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  return <MandateProgress address={address} />;
}
