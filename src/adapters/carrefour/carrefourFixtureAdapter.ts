import {
  JsonFixtureRetailerAdapter,
  type FixtureAdapterOptions,
} from "../fixtureAdapterBase";

export type CarrefourFixtureAdapterOptions = FixtureAdapterOptions;

export class CarrefourFixtureAdapter extends JsonFixtureRetailerAdapter {
  readonly retailerSlug = "carrefour" as const;
  readonly adapterName = "CarrefourFixtureAdapter";

  constructor(options: CarrefourFixtureAdapterOptions = {}) {
    super(options);
  }
}
