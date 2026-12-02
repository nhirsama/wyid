import { Globe, Key } from "@phosphor-icons/react";
import type { IdentityProviderTypeKey } from "@/lib/idp";

export function IdentityProviderIcon({ type = "unspecified", size = 18 }: { type?: IdentityProviderTypeKey; size?: number }) {
  switch (type) {
    case "google":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z" />
          <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3a7.17 7.17 0 0 1-10.67-3.77H1.4v3.09A12 12 0 0 0 12 24Z" />
          <path fill="#FBBC05" d="M5.39 14.32a7.21 7.21 0 0 1 0-4.64V6.59H1.4a12 12 0 0 0 0 10.82l3.99-3.09Z" />
          <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.4 6.59l3.99 3.09A7.16 7.16 0 0 1 12 4.75Z" />
        </svg>
      );
    case "github":
    case "github-es":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.27-.01-1.18-.02-2.14-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11.02 11.02 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.26 5.67.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
        </svg>
      );
    case "gitlab":
    case "gitlab-self-hosted":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#E24329" d="m12 22.1 4.14-12.74H7.86L12 22.1Z" />
          <path fill="#FC6D26" d="M12 22.1 7.86 9.36H2.07L12 22.1Zm0 0 4.14-12.74h5.79L12 22.1Z" />
          <path fill="#FCA326" d="M2.07 9.36.82 13.2a.85.85 0 0 0 .31.95L12 22.1 2.07 9.36Zm19.86 0 1.25 3.84a.85.85 0 0 1-.31.95L12 22.1l9.93-12.74Z" />
          <path fill="#E24329" d="M2.07 9.36h5.79L5.38 1.72a.43.43 0 0 0-.81 0L2.07 9.36Zm19.86 0h-5.79l2.48-7.64a.43.43 0 0 1 .81 0l2.5 7.64Z" />
        </svg>
      );
    case "apple":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M16.37 12.66c-.02-2.16 1.77-3.21 1.85-3.26-1.01-1.48-2.58-1.68-3.13-1.7-1.32-.14-2.6.79-3.27.79-.68 0-1.71-.77-2.82-.75-1.44.02-2.79.85-3.53 2.15-1.52 2.63-.39 6.51 1.07 8.63.72 1.04 1.57 2.2 2.69 2.16 1.09-.04 1.5-.7 2.81-.7 1.31 0 1.68.7 2.82.68 1.17-.02 1.91-1.05 2.62-2.09.84-1.21 1.18-2.39 1.2-2.45-.03-.01-2.29-.88-2.31-3.46ZM14.23 6.26c.59-.73.99-1.72.88-2.73-.85.04-1.91.57-2.52 1.29-.54.63-1.03 1.65-.9 2.63.96.07 1.94-.48 2.54-1.19Z" />
        </svg>
      );
    case "azure-ad":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
          <rect x="2" y="2" width="9.2" height="9.2" fill="#F25022" />
          <rect x="12.8" y="2" width="9.2" height="9.2" fill="#7FBA00" />
          <rect x="2" y="12.8" width="9.2" height="9.2" fill="#00A4EF" />
          <rect x="12.8" y="12.8" width="9.2" height="9.2" fill="#FFB900" />
        </svg>
      );
    case "saml":
    case "ldap":
    case "jwt":
      return <Key size={size} aria-hidden="true" />;
    default:
      return <Globe size={size} aria-hidden="true" />;
  }
}
