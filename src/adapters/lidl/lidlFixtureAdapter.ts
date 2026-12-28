import {
  JsonFixtureRetailerAdapter,
  type FixtureAdapterOptions,
} from "../fixtureAdapterBase";

export type LidlFixtureAdapterOptions = FixtureAdapterOptions;

export class LidlFixtureAdapter extends JsonFixtureRetailerAdapter {
  readonly retailerSlug = "lidl" as const;
  readonly adapterName = "LidlFixtureAdapter";

  constructor(options: LidlFixtureAdapterOptions = {}) {
    super(options);
  }
}
