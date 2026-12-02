export type IdentityProviderTypeKey =
  | "google"
  | "github"
  | "github-es"
  | "gitlab"
  | "gitlab-self-hosted"
  | "apple"
  | "azure-ad"
  | "oidc"
  | "oauth"
  | "saml"
  | "jwt"
  | "ldap"
  | "unspecified";

export type IdentityProviderAutoLinking = "unspecified" | "username" | "email";

export type IdentityProviderInfo = {
  id: string;
  name: string;
  type?: IdentityProviderTypeKey;
  creationAllowed: boolean;
  autoCreation: boolean;
  linkingAllowed?: boolean;
  autoLinking?: IdentityProviderAutoLinking;
};

const defaultProviderNames: Record<IdentityProviderTypeKey, string> = {
  google: "Google",
  github: "GitHub",
  "github-es": "GitHub Enterprise",
  gitlab: "GitLab",
  "gitlab-self-hosted": "GitLab",
  apple: "Apple",
  "azure-ad": "Microsoft",
  oidc: "OIDC",
  oauth: "OAuth",
  saml: "SAML",
  jwt: "JWT",
  ldap: "LDAP",
  unspecified: "第三方账号",
};

export function identityProviderLabel(provider: { name?: string; type?: IdentityProviderTypeKey }) {
  const custom = provider.name?.trim();
  if (custom) return custom;
  return defaultProviderNames[provider.type || "unspecified"] || "第三方账号";
}
