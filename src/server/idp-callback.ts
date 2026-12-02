/** ZITADEL sends `id` and `token` on its success redirect. */
export function readIdpCallbackIntent(params: URLSearchParams) {
  return {
    idpIntentId: params.get("id") || params.get("idp_intent_id") || params.get("idpIntentId") || "",
    idpIntentToken: params.get("token") || params.get("idp_intent_token") || params.get("idpIntentToken") || "",
  };
}
