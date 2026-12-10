# locations

The managed hierarchy (PRD 5.18): `state > institution > campus > zone`, plus top-level `hub` rows (city hubs: Awka, Owerri, Enugu, Onitsha, Lagos, Abuja) for Alumni / NYSC corpers. Preloaded with Anambra > UNIZIK > Awka Campus > Ifite, Tempsite, Aroma, Amansea, School Hostels.

- Admins **add, rename, reorder and switch on or off**. Rows are never deleted or moved (lodges and posts point at them). A trigger enforces the parent kind and a fixed parent.
- Students see a row only if it **and every parent above it** is on (`active_locations` view). Switching a campus off hides its zones without touching them.
- Lodges store `zone_id`; the text columns (state, institution, campus, zone) are copied from the chain on save, so older free-text lodges keep working.
- API: `GET /locations` (public, cached a minute), `GET/POST/PATCH /admin/locations` (audited).
SQL: `sql/034_locations.sql`.
