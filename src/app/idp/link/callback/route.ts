import { NextRequest, NextResponse } from "next/server";
import { siteUrl } from "@/lib/paths";
import { completeAccountIdpLink, type AccountIdpLinkStatus } from "@/server/account/idps";
import { getConfig } from "@/server/config";
import { readIdpCallbackIntent } from "@/server/idp-callback";
import { clearIdpLinkGrant, readIdpLinkGrant } from "@/server/session";

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const state = params.get("state") || "";
  const grant = await readIdpLinkGrant();
  const target = siteUrl("/account/settings/security", getConfig().appUrl);
  const matchesState = !!state && grant?.state === state;
  if (!matchesState || params.get("failed") === "1") {
    if (matchesState) await clearIdpLinkGrant();
    target.searchParams.set("idpLink", "failed");
    return NextResponse.redirect(target);
  }
  let status: AccountIdpLinkStatus = "failed";
  try {
    status = await completeAccountIdpLink({
      state,
      ...readIdpCallbackIntent(params),
    });
  } catch {
    status = "failed";
  }
  if ((await readIdpLinkGrant())?.state === state) await clearIdpLinkGrant();
  target.searchParams.set("idpLink", status);
  return NextResponse.redirect(target);
}
