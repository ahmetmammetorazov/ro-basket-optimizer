import {
  JsonFixtureRetailerAdapter,
  type FixtureAdapterOptions,
} from "../fixtureAdapterBase";

export type KauflandFixtureAdapterOptions = FixtureAdapterOptions;

export class KauflandFixtureAdapter extends JsonFixtureRetailerAdapter {
  readonly retailerSlug = "kaufland" as const;
  readonly adapterName = "KauflandFixtureAdapter";

  constructor(options: KauflandFixtureAdapterOptions = {}) {
    super(options);
  }
}
