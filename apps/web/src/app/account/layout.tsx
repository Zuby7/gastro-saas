import { PlatformCookieLink } from "@/lib/consent/platform-cookie-link";
import { AccountNav } from "./account-nav";

/**
 * Shared chrome for every `/account/**` page (visual-polish pass -- purely
 * additive presentation, no auth/data-fetching change): adds a persistent
 * top nav so the dashboard reads as one connected app instead of a stack of
 * disconnected pages each with its own "Zurück" link. Deliberately does not
 * duplicate any session/permission check here -- every page under this
 * layout already performs its own `supabase.auth.getUser()` +
 * `requireTenantPermission` gate and redirects/renders its own
 * access-denied state, so this layout never needs to (and must not)
 * short-circuit rendering itself.
 */
export default function AccountLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="workbench">
      <AccountNav />
      <div className="min-w-0">
        {children}
        <footer className="border-t border-neutral-200 px-5 py-4 text-sm sm:px-8">
          <PlatformCookieLink />
        </footer>
      </div>
    </div>
  );
}
