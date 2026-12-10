-- 034_locations.sql
-- Stage 9: the managed locations hierarchy (PRD 5.18). Idempotent.
--
--   state > institution > campus > zone      (Anambra > UNIZIK > Awka Campus > Ifite)
--   hub                                      (city hubs an Alumni / NYSC corper can move to: Awka, Owerri, Enugu, Onitsha, Lagos, Abuja)
--
-- Admins add, rename, reorder and deactivate rows at any time. Rows are never deleted (lodges and posts point at them).
-- A row is shown to students only when it AND every parent above it is active, so switching off a campus hides its zones
-- without touching them (switch it back on and they return). The parent of a row cannot change after it is created.

create table if not exists public.locations (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('state', 'institution', 'campus', 'zone', 'hub')),
  parent_id  uuid references public.locations (id) on delete restrict,
  name       text not null check (char_length(btrim(name)) between 2 and 80),
  is_active  boolean not null default true,
  sort_order integer not null default 0 check (sort_order between 0 and 100000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint locations_parent_chk check ((kind in ('state', 'hub')) = (parent_id is null))
);

-- no two siblings with the same name (case-insensitive)
create unique index if not exists locations_sibling_name_uidx
  on public.locations (coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, lower(btrim(name)));
create index if not exists locations_parent_idx on public.locations (parent_id, sort_order, name);

drop trigger if exists locations_set_updated_at on public.locations;
create trigger locations_set_updated_at before update on public.locations for each row execute function public.set_updated_at();

-- the right kind of parent, and a parent that never changes
create or replace function public.check_location_parent()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_parent_kind text;
begin
  if tg_op = 'UPDATE' then
    if new.parent_id is distinct from old.parent_id or new.kind <> old.kind then
      raise exception 'a location cannot be moved or change its kind' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.parent_id is not null then
    select kind into v_parent_kind from public.locations where id = new.parent_id;
    if (new.kind = 'institution' and v_parent_kind is distinct from 'state')
       or (new.kind = 'campus' and v_parent_kind is distinct from 'institution')
       or (new.kind = 'zone' and v_parent_kind is distinct from 'campus') then
      raise exception 'a % cannot sit under a %', new.kind, coalesce(v_parent_kind, 'missing parent') using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists locations_check_parent on public.locations;
create trigger locations_check_parent before insert or update on public.locations for each row execute function public.check_location_parent();

-- What students may pick: active, with every ancestor active.
create or replace view public.active_locations with (security_invoker = true) as
  select l.id, l.kind, l.parent_id, l.name, l.sort_order
    from public.locations l
    left join public.locations p1 on p1.id = l.parent_id
    left join public.locations p2 on p2.id = p1.parent_id
    left join public.locations p3 on p3.id = p2.parent_id
   where l.is_active and coalesce(p1.is_active, true) and coalesce(p2.is_active, true) and coalesce(p3.is_active, true);

alter table public.locations enable row level security;
drop policy if exists locations_select_active on public.locations;
create policy locations_select_active on public.locations for select to anon, authenticated using (is_active);
drop policy if exists locations_select_admin on public.locations;
create policy locations_select_admin on public.locations for select to authenticated using (public.is_admin());

-- Preloaded: Anambra > UNIZIK > Awka Campus > Ifite, Tempsite, Aroma, Amansea, School Hostels; plus the six city hubs.
do $$
declare
  v_state uuid; v_inst uuid; v_campus uuid; z text; i integer := 0; h text;
begin
  insert into public.locations (kind, name, sort_order) select 'state', 'Anambra', 0
   where not exists (select 1 from public.locations where kind = 'state' and lower(name) = 'anambra');
  select id into v_state from public.locations where kind = 'state' and lower(name) = 'anambra';

  insert into public.locations (kind, parent_id, name) select 'institution', v_state, 'UNIZIK'
   where not exists (select 1 from public.locations where kind = 'institution' and parent_id = v_state and lower(name) = 'unizik');
  select id into v_inst from public.locations where kind = 'institution' and parent_id = v_state and lower(name) = 'unizik';

  insert into public.locations (kind, parent_id, name) select 'campus', v_inst, 'Awka Campus'
   where not exists (select 1 from public.locations where kind = 'campus' and parent_id = v_inst and lower(name) = 'awka campus');
  select id into v_campus from public.locations where kind = 'campus' and parent_id = v_inst and lower(name) = 'awka campus';

  foreach z in array array['Ifite', 'Tempsite', 'Aroma', 'Amansea', 'School Hostels'] loop
    i := i + 1;
    insert into public.locations (kind, parent_id, name, sort_order) select 'zone', v_campus, z, i
     where not exists (select 1 from public.locations where kind = 'zone' and parent_id = v_campus and lower(name) = lower(z));
  end loop;

  i := 0;
  foreach h in array array['Awka', 'Owerri', 'Enugu', 'Onitsha', 'Lagos', 'Abuja'] loop
    i := i + 1;
    insert into public.locations (kind, name, sort_order) select 'hub', h, i
     where not exists (select 1 from public.locations where kind = 'hub' and lower(name) = lower(h));
  end loop;
end $$;

-- Lodges can point at their zone. The text columns stay (they are copied from the chain on save), so older lodges keep working.
alter table public.lodge_listings add column if not exists zone_id uuid references public.locations (id) on delete set null;
create index if not exists lodge_listings_zone_id_idx on public.lodge_listings (zone_id) where status = 'active';
