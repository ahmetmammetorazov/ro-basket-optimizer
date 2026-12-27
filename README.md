# Grocery Discount Finder — Ploiești MVP (`RO-PH`)

A Romanian grocery basket optimizer web application helping shoppers compare deals and minimize total basket cost across **Lidl, Kaufland, Carrefour, and Profi** in **Ploiești, Prahova County** (currency: `RON`).

## Location & Honest Data Boundaries

- **MVP Region Scope:** `Ploiești`, `Prahova County` (`RO-PH`). Store branches, flyer validity windows, and fixture payloads are scoped to Ploiești rather than assuming uniform nationwide pricing.
- **Data Provenance:** Early milestones run in `DATA_SOURCE_MODE=fixture` with fixture-backed offers. No retailer APIs are fabricated, and scraped/flyer prices are never presented as guaranteed checkout prices. Every offer will carry provenance metadata (`city`, `county`, `store_scope`, `source_type`, `source_url`, `fetched_at`, `valid_from`, `valid_to`, `promo_type`, `confidence_score`).

## Stack

- **Web & API:** Next.js (App Router), React, TypeScript (`strict`)
- **Database & ORM:** PostgreSQL + Prisma (`prisma/schema.prisma`)
- **Validation & Contracts:** Zod
- **Testing:** Vitest
- **Styling:** Tailwind CSS

## Scalability-Oriented Layout

The repository separates pure domain logic, data access, retailer ingestion, and UI delivery so components can scale independently (e.g., moving retailer ingestion/OCR into background workers, adding read caching, or expanding to additional Romanian counties/cities):

```text
├── prisma/                      # Prisma schema, migrations, and seed scripts
├── fixtures/
│   └── ro-ph-ploiesti/          # Region-partitioned fixtures (Ploiești, RO-PH)
│       └── offers/              # Raw fixture payloads per retailer
└── src/
    ├── config/                  # Runtime & region configuration
    ├── domain/                  # Pure Zod contracts, TS types, money/unit math (framework-agnostic)
    ├── db/                      # Prisma client singleton & repository layer
    ├── adapters/                # RetailerAdapter interface, chain adapters, flyer/OCR contract
    ├── services/                # Stateless business logic (list parser, basket optimizer)
    └── app/                     # Thin Next.js App Router UI & API handlers
```

## Milestone Progress

- [x] **Step 1:** Repo structure & stack setup (Next.js/TS + Prisma + Zod + Vitest, Ploiești layout)
- [ ] **Step 2:** Core TypeScript contracts & Prisma PostgreSQL schema
- [ ] **Step 3:** Seeded Ploiești fixture dataset (~30–50 RON items across 4 chains)
- [ ] **Step 4:** Natural-language grocery list parser + ambiguity chips
- [ ] **Step 5:** Adapter interface + `lidl` fixture adapter + unit tests
- [ ] **Step 6:** Basket optimizer service (single store vs. split basket)
- [ ] **Step 7:** Minimal UI vertical slice
- [ ] **Step 8:** Remaining 3 retailer adapters (`kaufland`, `carrefour`, `profi`) + flyer/OCR contract
