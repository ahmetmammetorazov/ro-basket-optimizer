import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Coș Optimizer — Ploiești Value Centre (RO-PH)",
  description:
    "Smart Romanian grocery & personal care basket optimizer comparing Lidl, Kaufland, and Carrefour at Ploiești Value Centre (RON).",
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
        className="notranslate min-h-screen bg-[#F5F7FA] font-sans text-slate-900 selection:bg-emerald-100 selection:text-emerald-950"
        translate="no"
        suppressHydrationWarning
      >
        {children}
      </body>
    </html>
  );
}
