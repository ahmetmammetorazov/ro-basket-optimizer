import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Coș Optimizer — Ploiești (RO-PH)",
  description:
    "Romanian grocery basket optimizer comparing Lidl, Kaufland, and Carrefour in Ploiești Value Centre, Prahova County (RON).",
  other: {
    google: "notranslate",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="ro"
      translate="no"
      className="notranslate"
      suppressHydrationWarning
    >
      <body
        className="notranslate min-h-screen bg-slate-50 text-slate-900"
        translate="no"
        suppressHydrationWarning
      >
        {children}
      </body>
    </html>
  );
}
