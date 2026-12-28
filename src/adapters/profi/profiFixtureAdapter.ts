import {
  JsonFixtureRetailerAdapter,
  type FixtureAdapterOptions,
} from "../fixtureAdapterBase";

export type ProfiFixtureAdapterOptions = FixtureAdapterOptions;

export class ProfiFixtureAdapter extends JsonFixtureRetailerAdapter {
  readonly retailerSlug = "profi" as const;
  readonly adapterName = "ProfiFixtureAdapter";

  constructor(options: ProfiFixtureAdapterOptions = {}) {
    super(options);
  }
}
