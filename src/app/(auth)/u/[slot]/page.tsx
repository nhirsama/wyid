import { notFound } from "next/navigation";
import { redirectToApp } from "@/server/redirect";
import { AuthPanel } from "@/components/auth/auth-shell";
import { Notice } from "@/components/ui/form";
import { accountSlotPath, parseAccountSlot } from "@/lib/account/routes";
import { readAuthenticatedSession } from "@/server/session";
import { inspectAuthentication, type AuthenticationState } from "@/server/authentication";
import { logout, resumeAccountAuthentication } from "@/server/actions";

export const metadata = { title: "账号" };

export default async function AccountPage({ params }: { params: Promise<{ slot: string }> }) {
  const slot = parseAccountSlot((await params).slot);
  if (slot === null) notFound();

  const session = await readAuthenticatedSession(slot);
  if (!session) redirectToApp("/login");

  let state: AuthenticationState;
  try {
    state = await inspectAuthentication(session, session.userId);
  } catch {
    redirectToApp("/login");
  }

  if (state.step !== "complete") return <AuthPanel title="继续身份验证" description="账号的验证要求尚未完成或已过期。">
    <div className="result-stack">
      <Notice>请完成账号要求的全部验证后再继续。</Notice>
      <form action={resumeAccountAuthentication.bind(null, slot)}><button className="button primary-button wide" type="submit">继续身份验证</button></form>
      <form action={logout.bind(null, slot)}><button className="button secondary-button wide" type="submit">重新登录</button></form>
    </div>
  </AuthPanel>;

  redirectToApp(accountSlotPath(slot, "/apps"));
}
