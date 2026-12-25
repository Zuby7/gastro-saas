/* eslint-disable @next/next/no-img-element -- local, pre-sized WebP assets on Cloudflare Workers */
import Link from "next/link";
import { ArrowRight, ArrowUpRight, ChefHat, ChevronDown, FlaskConical, QrCode } from "lucide-react";
import { PlatformCookieLink } from "@/lib/consent/platform-cookie-link";
import {
  BRAND_NAME,
  DEMO_HREF,
  FAQS,
  FEATURES,
  LOGIN_HREF,
  PAYMENT_METHODS,
  REGISTER_HREF,
  STEPS,
} from "./_landing/content";
import "./landing.css";

export default function Home() {
  return (
    <div className="landing">
      <a href="#inhalt" className="lp-skip">
        Zum Inhalt springen
      </a>
      <header className="site-bar">
        <div className="wrap">
          <Link href="/" className="wordmark">
            <ChefHat aria-hidden="true" size={29} />
            {BRAND_NAME}
          </Link>
          <nav aria-label="Hauptnavigation">
            <a href="#funktionen">Funktionen</a>
            <a href="#schritte">Einrichtung</a>
            <a href="#faq">FAQ</a>
          </nav>
          <div className="site-actions">
            <Link href={LOGIN_HREF}>Login</Link>
            <Link href={REGISTER_HREF} className="lp-button">
              Registrieren <ArrowUpRight size={17} aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>
      <main id="inhalt">
        <section className="dining">
          <img
            src="/landing/table-service.webp"
            width={1881}
            height={836}
            decoding="async"
            fetchPriority="high"
            alt="Die digitale Karte der Trattoria Da Mario auf dem Smartphone neben einem Teller Pasta"
          />
          <div className="wrap">
            <div className="dining-copy">
              <p className="pilot">
                <FlaskConical size={16} aria-hidden="true" />
                Pilotphase · Zahlungen im Testmodus
              </p>
              <h1>
                Speisekarte, Bestellung und Zahlung <em>in einem System</em>
              </h1>
              <p className="intro">
                Ihre Gäste bestellen per QR-Code am Tisch. In der Küche kommt die Bestellung direkt
                auf den Bildschirm.
              </p>
              <div className="hero-actions">
                <Link href={DEMO_HREF} className="lp-button">
                  <QrCode size={19} aria-hidden="true" />
                  Live-Demo ansehen
                </Link>
                <Link href={REGISTER_HREF} className="text-action">
                  Restaurant registrieren <ArrowRight size={17} aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="funktionen" className="wrap section-space">
          <h2 id="funktionen">Vom Tisch bis in die Küche</h2>
          <div className="product-grid">
            {FEATURES.map((item, index) => (
              <section key={item.image} aria-labelledby={`feature-${index}`}>
                <p className="kicker">{item.eyebrow}</p>
                <h2 id={`feature-${index}`}>{item.title}</h2>
                <p>{item.description}</p>
                <img
                  src={`/landing/${item.image}`}
                  alt={item.alt}
                  width={item.width}
                  height={item.height}
                  decoding="async"
                  loading="lazy"
                />
              </section>
            ))}
          </div>
        </section>

        <section className="showcase section-space" aria-labelledby="showcase">
          <div className="wrap">
            <p className="kicker">Restaurant-Dashboard</p>
            <h2 id="showcase">Was steht als Nächstes an?</h2>
            <p>
              Ihr Team sieht offene Bestellungen, markiert Gerichte als fertig und behält die
              Abholung im Blick.
            </p>
            <img
              src="/landing/showcase-dashboard.webp"
              width={1280}
              height={800}
              alt="Bestellungen nach Status im Restaurant-Dashboard"
              decoding="async"
              loading="lazy"
            />
          </div>
        </section>
        <section className="wrap section-space split-row" aria-labelledby="zahlarten">
          <div>
            <h2 id="zahlarten">Direkt am Tisch bezahlen</h2>
            <p>Die verfügbare Auswahl hängt vom Restaurant und vom Gerät ab.</p>
            <ul aria-label="Zahlungsarten">
              {PAYMENT_METHODS.map((method) => (
                <li key={method}>{method}</li>
              ))}
            </ul>
            <p>
              <strong>Pilotphase / Testmodus:</strong> Es wird kein Geld abgebucht.
            </p>
          </div>
          <div className="mobile-pair">
            <img
              src="/landing/hero-phone-cart.webp"
              width={390}
              height={844}
              alt="Warenkorb mit Gerichten vor dem Bezahlen"
              decoding="async"
              loading="lazy"
            />
            <img
              src="/landing/hero-phone-status.webp"
              width={390}
              height={844}
              alt="Status der Bestellung nach der Zahlung"
              decoding="async"
              loading="lazy"
            />
          </div>
        </section>
        <section className="setup section-space" aria-labelledby="schritte">
          <div className="wrap">
            <h2 id="schritte">Ihre erste digitale Karte</h2>
            <ol>
              {STEPS.map((step) => (
                <li key={step.number}>
                  <span>{step.number}</span>
                  <h3>{step.title}</h3>
                  <p>{step.description}</p>
                </li>
              ))}
            </ol>
            <Link href={REGISTER_HREF} className="lp-button">
              Restaurant registrieren <ArrowRight size={18} aria-hidden="true" />
            </Link>
          </div>
        </section>
        <section className="wrap section-space split-row faq" aria-labelledby="faq">
          <h2 id="faq">Häufige Fragen</h2>
          <div>
            {FAQS.map((item) => (
              <details key={item.question}>
                <summary>
                  {item.question}
                  <ChevronDown size={19} aria-hidden="true" />
                </summary>
                <p>{item.answer}</p>
              </details>
            ))}
          </div>
        </section>
      </main>
      <footer className="wrap">
        <span className="wordmark">
          <ChefHat aria-hidden="true" />
          {BRAND_NAME}
        </span>
        <nav aria-label="Footer">
          <Link href={LOGIN_HREF}>Login</Link>
          <Link href={REGISTER_HREF}>Restaurant registrieren</Link>
          <Link href={DEMO_HREF}>Live-Demo ansehen</Link>
          <Link href="/datenschutz">Datenschutz</Link>
          <PlatformCookieLink />
        </nav>
      </footer>
    </div>
  );
}
