import { MandateProgress } from "../../../components/MandateProgress";
export const metadata = { title: "Cash request" };
export default async function Page({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  return <MandateProgress address={address} />;
}
