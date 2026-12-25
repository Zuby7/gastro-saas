"use client";

import { useState } from "react";
import {
  ChefHat,
  Menu,
  X,
  LayoutDashboard,
  BookOpen,
  ClipboardList,
  CreditCard,
  ChartNoAxesCombined,
  Star,
  Plug,
  ShieldCheck,
  Store,
  QrCode,
} from "lucide-react";
import { BRAND_NAME } from "../_landing/content";
import Link from "next/link";
import { usePathname } from "next/navigation";

interface AccountNavLink {
  href: string;
  label: string;
}

/**
 * Persistent chrome shared by every `/account/**` page (visual-polish pass,
 * no acceptance-criteria/behavior change): before this, each page was an
 * island with its own ad-hoc "Zurück" link back to `/account` and no way to
 * jump directly between sections. This is presentation only -- every linked
 * page independently re-checks its own permission gate server-side (see
 * e.g. `./integrations/page.tsx`), so a link rendering here for a member
 * without that permission just leads to that page's own access-denied
 * message, never a bypass.
 */
const NAV_LINKS: AccountNavLink[] = [
  { href: "/account", label: "Übersicht" },
  { href: "/account/menu", label: "Speisekarte" },
  { href: "/account/orders", label: "Bestellungen" },
  { href: "/account/payments", label: "Zahlungen" },
  { href: "/account/analytics", label: "Analytics" },
  { href: "/account/reviews", label: "Bewertungen" },
  { href: "/account/integrations", label: "Integrationen" },
  { href: "/account/privacy", label: "Datenschutz" },
  { href: "/account/profile", label: "Profil" },
  { href: "/account/qr", label: "QR-Code" },
];

function isActive(pathname: string, href: string): boolean {
  if (href === "/account") {
    return pathname === "/account";
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

const icons = [
  LayoutDashboard,
  BookOpen,
  ClipboardList,
  CreditCard,
  ChartNoAxesCombined,
  Star,
  Plug,
  ShieldCheck,
  Store,
  QrCode,
];

export function AccountNav() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <header
      className="rail"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setOpen(false);
          event.currentTarget.querySelector("button")?.focus();
        }
      }}
    >
      <div className="rail-head">
        <Link href="/" className="wordmark">
          <ChefHat aria-hidden="true" />
          {BRAND_NAME}
        </Link>
        <button
          type="button"
          aria-label={open ? "Menü schließen" : "Menü öffnen"}
          aria-expanded={open}
          aria-controls="account-links"
          onClick={() => setOpen(!open)}
        >
          {open ? <X /> : <Menu />}
        </button>
      </div>
      <nav aria-label="Konto-Navigation" id="account-links" className={open ? "open" : ""}>
        {NAV_LINKS.map((link, index) => {
          const Icon = icons[index]!;
          return (
            <Link
              key={link.href}
              href={link.href}
              aria-current={isActive(pathname, link.href) ? "page" : undefined}
              onClick={() => setOpen(false)}
            >
              <Icon aria-hidden="true" size={18} />
              {link.label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
