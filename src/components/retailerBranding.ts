import type { RetailerSlug } from "@/domain";

export interface RetailerVisualTheme {
  name: string;
  shortName: string;
  accentBg: string;
  accentText: string;
  softBg: string;
  softBorder: string;
  softText: string;
  dotColor: string;
  barColor: string;
  loyaltyLabel: string;
}

export const RETAILER_THEME: Record<RetailerSlug, RetailerVisualTheme> = {
  lidl: {
    name: "Lidl",
    shortName: "Lidl",
    accentBg: "bg-[#0050AA]",
    accentText: "text-white",
    softBg: "bg-[#0050AA]/8",
    softBorder: "border-[#0050AA]/25",
    softText: "text-[#003E85]",
    dotColor: "bg-[#0050AA]",
    barColor: "bg-[#0050AA]",
    loyaltyLabel: "Lidl Plus",
  },
  kaufland: {
    name: "Kaufland",
    shortName: "Kaufland",
    accentBg: "bg-[#E10915]",
    accentText: "text-white",
    softBg: "bg-[#E10915]/8",
    softBorder: "border-[#E10915]/25",
    softText: "text-[#B10710]",
    dotColor: "bg-[#E10915]",
    barColor: "bg-[#E10915]",
    loyaltyLabel: "Kaufland Card",
  },
  carrefour: {
    name: "Carrefour",
    shortName: "Carrefour",
    accentBg: "bg-[#004E9E]",
    accentText: "text-white",
    softBg: "bg-[#004E9E]/8",
    softBorder: "border-[#004E9E]/25",
    softText: "text-[#003C7A]",
    dotColor: "bg-[#004E9E]",
    barColor: "bg-[#004E9E]",
    loyaltyLabel: "Act for Good",
  },
};

export function formatRon(value: number): string {
  return `${value.toFixed(2)} RON`;
}

export function formatInt(value: number): string {
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatRoTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
