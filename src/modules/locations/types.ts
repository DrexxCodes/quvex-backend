export const LOCATION_KINDS = ['state', 'institution', 'campus', 'zone', 'hub'] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];

export interface LocationNode {
  id: string;
  kind: LocationKind;
  parentId: string | null;
  name: string;
  sortOrder: number;
}

/** What the admin sees: the same plus whether it is switched on. */
export interface AdminLocation extends LocationNode {
  isActive: boolean;
}

/** The names from the state down to this zone, used to fill a lodge's text columns. */
export interface ZoneChain {
  zoneId: string;
  state: string;
  institution: string;
  campus: string;
  zone: string;
}
