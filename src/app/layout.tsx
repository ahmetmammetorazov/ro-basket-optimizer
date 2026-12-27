import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Grocery Discount Finder — Ploiești (RO-PH)",
  description:
    "Romanian grocery basket optimizer across Lidl, Kaufland, Carrefour, and Profi in Ploiești, Prahova County.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ro">
      <body>{children}</body>
    </html>
  );
}
