import { notFound } from "next/navigation";
import { redirectToApp } from "@/server/redirect";
import { AccountPortal } from "@/components/account/portal";
import { accountConfig, accountIdentity, accountProfile } from "@/server/account/identity";
import { AccountError } from "@/server/account/errors";
import { accountSlotPath, decodeAccountSegments, isAccountRoute, parseAccountSlot } from "@/lib/account/routes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "账号门户" };

export default async function AccountPortalPage({ params }: { params: Promise<{ slot: string; path: string[] }> }) {
  const { slot: rawSlot, path } = await params;
  const slot = parseAccountSlot(rawSlot);
  if (slot === null) notFound();
  let route: string;
  try { route = `/${decodeAccountSegments(path).join("/")}`; }
  catch { notFound(); }
  if (!isAccountRoute(route)) notFound();
  let identity;
  try { identity = await accountIdentity(slot); }
  catch (error) {
    if (!(error instanceof AccountError)) throw error;
    redirectToApp(error.code === "authentication_incomplete" ? accountSlotPath(slot) : "/login");
  }
  return <AccountPortal key={`${slot}:${identity.ref.userId}:${identity.ref.sessionId}`} slot={slot} route={route} initialAccount={accountProfile(identity.state.user, identity.state.session)} config={accountConfig(identity.state)} />;
}
