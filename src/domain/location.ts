import { z } from "zod";
import { SUPPORTED_RETAILERS } from "@/config/location";

export const RetailerSlugSchema = z.enum(SUPPORTED_RETAILERS);
export type RetailerSlug = z.infer<typeof RetailerSlugSchema>;

export const StoreScopeSchema = z.enum([
  "branch_verified",
  "ploiesti_city_flyer",
  "chain_flyer_unverified_local",
]);
export type StoreScope = z.infer<typeof StoreScopeSchema>;

export const LocationScopeSchema = z.object({
  country_code: z.literal("RO"),
  county_code: z.string().min(2).max(16),
  county: z.string().min(1).max(100),
  city: z.string().min(1).max(100),
  region_slug: z.string().min(2).max(100),
  currency: z.literal("RON"),
});
export type LocationScope = z.infer<typeof LocationScopeSchema>;

export const StoreBranchSchema = z.object({
  id: z.string().min(1),
  retailer_slug: RetailerSlugSchema,
  city: z.string().min(1),
  county: z.string().min(1),
  county_code: z.string().min(2),
  name: z.string().min(1),
  address: z.string().min(1),
  external_branch_code: z.string().min(1).nullable().default(null),
  latitude: z.number().min(-90).max(90).nullable().default(null),
  longitude: z.number().min(-180).max(180).nullable().default(null),
  is_active: z.boolean().default(true),
});
export type StoreBranch = z.infer<typeof StoreBranchSchema>;
