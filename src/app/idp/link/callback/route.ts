import { NextRequest, NextResponse } from "next/server";
import { accountSlotPath, isAccountSlot } from "@/lib/account/routes";
import { siteUrl } from "@/lib/paths";
import { completeAccountIdpLink, type AccountIdpLinkStatus } from "@/server/account/idps";
import { getConfig } from "@/server/config";
import { readIdpLinkGrant, clearIdpLinkGrant } from "@/server/session";
import { readIdpCallbackIntent } from "@/server/idp-callback";

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const state = params.get("state") || "";
  const grant = await readIdpLinkGrant();
  const slot = grant && isAccountSlot(grant.slot) ? grant.slot : 0;
  const target = siteUrl(accountSlotPath(slot, "/settings/security"), getConfig().appUrl);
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
