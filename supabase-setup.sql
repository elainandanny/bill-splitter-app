-- Bill Splitter: run once in your Supabase project's SQL Editor (paste all, click Run).
-- Everything is prefixed "bill_" so it sits safely next to other apps' tables.
-- Safe to re-run.

create extension if not exists pgcrypto;

-- ---------- Tables ----------
create table if not exists public.bill_bills (
  id          text primary key,
  title       text not null default 'Bill',
  tax_type    text not null default 'dollar'  check (tax_type in ('dollar','percent')),
  tax_value   numeric(10,2) not null default 0,
  tip_type    text not null default 'percent' check (tip_type in ('dollar','percent')),
  tip_value   numeric(10,2) not null default 0,
  rounding    text not null default 'none'    check (rounding in ('none','person')),
  status      text not null default 'open'    check (status in ('open','final')),
  created_at  timestamptz not null default now()
);

-- Host keys live in their own table that the public can never read.
create table if not exists public.bill_secrets (
  bill_id   text primary key references public.bill_bills(id) on delete cascade,
  host_key  text not null
);

-- Host PIN: only someone with the PIN can start new bills.
create table if not exists public.bill_admin (
  id          int primary key default 1 check (id = 1),
  create_pin  text
);

create table if not exists public.bill_items (
  id        uuid primary key,
  bill_id   text not null references public.bill_bills(id) on delete cascade,
  name      text not null,
  price     numeric(10,2) not null,
  position  int not null default 0
);

create table if not exists public.bill_people (
  id          uuid primary key default gen_random_uuid(),
  bill_id     text not null references public.bill_bills(id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 40),
  created_at  timestamptz not null default now()
);

create table if not exists public.bill_claims (
  bill_id    text not null references public.bill_bills(id) on delete cascade,
  item_id    uuid not null references public.bill_items(id) on delete cascade,
  person_id  uuid not null references public.bill_people(id) on delete cascade,
  primary key (item_id, person_id)
);

-- ---------- Added in v2: done/paid status, host flag, shared items, fees & discounts ----------
alter table public.bill_people add column if not exists done    boolean not null default false;
alter table public.bill_people add column if not exists paid    boolean not null default false;
alter table public.bill_people add column if not exists is_host boolean not null default false;
alter table public.bill_items  add column if not exists shared    boolean not null default false;
alter table public.bill_items  add column if not exists split_all boolean not null default false;
alter table public.bill_bills  add column if not exists fee_type   text not null default 'dollar' check (fee_type in ('dollar','percent'));
alter table public.bill_bills  add column if not exists fee_value  numeric(10,2) not null default 0;
alter table public.bill_bills  add column if not exists disc_type  text not null default 'dollar' check (disc_type in ('dollar','percent'));
alter table public.bill_bills  add column if not exists disc_value numeric(10,2) not null default 0;
alter table public.bill_bills  add column if not exists accent text check (accent ~ '^#[0-9a-fA-F]{6}$');

create index if not exists bill_items_bill_idx  on public.bill_items(bill_id);
create index if not exists bill_people_bill_idx on public.bill_people(bill_id);
create index if not exists bill_claims_bill_idx on public.bill_claims(bill_id);

-- ---------- Row level security ----------
alter table public.bill_bills   enable row level security;
alter table public.bill_secrets enable row level security;
alter table public.bill_admin   enable row level security;
alter table public.bill_items   enable row level security;
alter table public.bill_people  enable row level security;
alter table public.bill_claims  enable row level security;

create or replace function public.bill_is_open(p_bill text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from bill_bills where id = p_bill and status = 'open');
$$;

drop policy if exists bill_bills_read   on public.bill_bills;
drop policy if exists bill_items_read   on public.bill_items;
drop policy if exists bill_people_read  on public.bill_people;
drop policy if exists bill_claims_read  on public.bill_claims;
drop policy if exists bill_people_join  on public.bill_people;
drop policy if exists bill_claims_add   on public.bill_claims;
drop policy if exists bill_claims_del   on public.bill_claims;

create policy bill_bills_read  on public.bill_bills  for select to anon, authenticated using (true);
create policy bill_items_read  on public.bill_items  for select to anon, authenticated using (true);
create policy bill_people_read on public.bill_people for select to anon, authenticated using (true);
create policy bill_claims_read on public.bill_claims for select to anon, authenticated using (true);

-- Friends can join and tap items only while the bill is open.
create policy bill_people_join on public.bill_people for insert to anon, authenticated
  with check (public.bill_is_open(bill_id));

create policy bill_claims_add on public.bill_claims for insert to anon, authenticated
  with check (
    public.bill_is_open(bill_id)
    and exists (select 1 from public.bill_items  i where i.id = item_id   and i.bill_id = bill_claims.bill_id)
    and exists (select 1 from public.bill_people p where p.id = person_id and p.bill_id = bill_claims.bill_id)
  );

create policy bill_claims_del on public.bill_claims for delete to anon, authenticated
  using (public.bill_is_open(bill_id));

-- Friends can mark themselves done / paid, and mark items as shared (only those columns).
drop policy if exists bill_people_status on public.bill_people;
create policy bill_people_status on public.bill_people for update to anon, authenticated
  using (true) with check (true);
drop policy if exists bill_items_share on public.bill_items;

-- ---------- Host-only actions (checked against the secret host key) ----------
create or replace function public.bill_check_host(p_bill text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from bill_secrets where bill_id = p_bill and host_key = p_key) then
    raise exception 'Only the host can do that';
  end if;
end $$;

drop function if exists public.bill_create(text, text, text);  -- old version without a PIN


-- Deletes the whole bill (items, people, picks) for everyone.
create or replace function public.bill_delete(p_bill text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  delete from bill_bills where id = p_bill;
end $$;

-- Removes every item (and everyone's picks) from a bill.
create or replace function public.bill_clear_items(p_bill text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  delete from bill_items where bill_id = p_bill;
end $$;

-- Host login: with the PIN, any browser can list every bill and get its host key.
create or replace function public.bill_host_bills(p_pin text)
returns table (bill_id text, title text, status text, created_at timestamptz, host_key text)
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from bill_admin a where a.id = 1 and a.create_pin = p_pin) then
    raise exception 'Wrong host PIN';
  end if;
  return query
    select b.id, b.title, b.status, b.created_at, s.host_key
    from bill_bills b join bill_secrets s on s.bill_id = b.id
    order by b.created_at desc;
end $$;

create or replace function public.bill_update(p_bill text, p_key text, p_patch jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  update bill_bills set
    title      = case when p_patch ? 'title' then left(coalesce(p_patch->>'title', ''), 60) else title end,
    tax_type   = coalesce(p_patch->>'tax_type', tax_type),
    tax_value  = coalesce((p_patch->>'tax_value')::numeric, tax_value),
    tip_type   = coalesce(p_patch->>'tip_type', tip_type),
    tip_value  = coalesce((p_patch->>'tip_value')::numeric, tip_value),
    fee_type   = coalesce(p_patch->>'fee_type', fee_type),
    fee_value  = coalesce((p_patch->>'fee_value')::numeric, fee_value),
    disc_type  = coalesce(p_patch->>'disc_type', disc_type),
    disc_value = coalesce((p_patch->>'disc_value')::numeric, disc_value),
    accent     = coalesce(p_patch->>'accent', accent),
    rounding   = coalesce(p_patch->>'rounding', rounding),
    status     = coalesce(p_patch->>'status', status)
  where id = p_bill;
end $$;

-- Adds new items or updates existing ones (matched by id).
create or replace function public.bill_add_items(p_bill text, p_key text, p_items jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  insert into bill_items (id, bill_id, name, price, position, split_all, shared)
  select (e->>'id')::uuid, p_bill, left(e->>'name', 80), (e->>'price')::numeric, coalesce((e->>'position')::int, 0),
         coalesce((e->>'split_all')::boolean, false), coalesce((e->>'shared')::boolean, false)
  from jsonb_array_elements(p_items) e
  on conflict (id) do update
    set name = excluded.name, price = excluded.price, position = excluded.position,
        split_all = excluded.split_all, shared = excluded.shared
    where bill_items.bill_id = p_bill;
end $$;

create or replace function public.bill_delete_item(p_bill text, p_key text, p_item uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  delete from bill_items where id = p_item and bill_id = p_bill;
end $$;

create or replace function public.bill_remove_person(p_bill text, p_key text, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  delete from bill_people where id = p_person and bill_id = p_bill;
end $$;

-- ---------- Permissions ----------
grant usage on schema public to anon, authenticated;
grant select on public.bill_bills, public.bill_items, public.bill_people, public.bill_claims to anon, authenticated;
revoke insert on public.bill_people from anon, authenticated;
grant insert (id, bill_id, name) on public.bill_people to anon, authenticated;
revoke update on public.bill_people, public.bill_items, public.bill_bills from anon, authenticated;
grant update (done, paid, name) on public.bill_people to anon, authenticated;
grant insert, delete on public.bill_claims to anon, authenticated;
revoke all on public.bill_secrets from anon, authenticated;
revoke all on public.bill_admin from anon, authenticated;
grant execute on function
  public.bill_is_open(text),
  public.bill_delete(text, text),
  public.bill_clear_items(text, text),
  public.bill_host_bills(text),
  public.bill_update(text, text, jsonb),
  public.bill_add_items(text, text, jsonb),
  public.bill_delete_item(text, text, uuid),
  public.bill_remove_person(text, text, uuid)
to anon, authenticated;

-- ---------- Added in v3: auto-finalize ----------
alter table public.bill_bills add column if not exists last_activity timestamptz not null default now();

-- Any pick, join, rename or done/undone marks the bill as active
create or replace function public.bill_touch() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    update bill_bills set last_activity = now() where id = old.bill_id;
  else
    update bill_bills set last_activity = now() where id = new.bill_id;
  end if;
  return null;
end $$;

drop trigger if exists bill_touch_claims on public.bill_claims;
drop trigger if exists bill_touch_people on public.bill_people;
drop trigger if exists bill_touch_items  on public.bill_items;
create trigger bill_touch_claims after insert or update or delete on public.bill_claims for each row execute function public.bill_touch();
create trigger bill_touch_people after insert or update or delete on public.bill_people for each row execute function public.bill_touch();
create trigger bill_touch_items  after insert or update or delete on public.bill_items  for each row execute function public.bill_touch();

-- Finalizes only when every item is picked, every friend is done, and nothing changed for 30 seconds.
-- Returns 0 = finalized, >0 = seconds still to wait, -1 = not ready.
create or replace function public.bill_try_finalize(p_bill text) returns int
language plpgsql security definer set search_path = public as $$
declare b bill_bills; wait int;
begin
  select * into b from bill_bills where id = p_bill for update;
  if not found or b.status <> 'open' then return -1; end if;
  if not exists (select 1 from bill_items where bill_id = p_bill) then return -1; end if;
  if exists (select 1 from bill_items i where i.bill_id = p_bill and not i.split_all
             and not exists (select 1 from bill_claims c where c.item_id = i.id)) then return -1; end if;
  if not exists (select 1 from bill_people where bill_id = p_bill and not is_host) then return -1; end if;
  if exists (select 1 from bill_people where bill_id = p_bill and not is_host and not done) then return -1; end if;
  wait := 30 - floor(extract(epoch from (now() - b.last_activity)))::int;
  if wait > 0 then return wait; end if;
  update bill_bills set status = 'final' where id = p_bill;
  return 0;
end $$;

-- Optional safety net for when every phone is closed (see the note in the app's README/chat)
create or replace function public.bill_auto_finalize_all() returns void
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id from bill_bills
           where status = 'open' and last_activity < now() - interval '30 seconds' and last_activity > now() - interval '1 day'
  loop
    perform bill_try_finalize(r.id);
  end loop;
end $$;

grant execute on function public.bill_try_finalize(text) to anon, authenticated;
revoke execute on function public.bill_auto_finalize_all() from anon, authenticated, public;

-- ---------- Added in v4: settings, safe slot claiming ----------
-- Host settings everyone can read (payment info and accent color); only the PIN can change them.
create table if not exists public.bill_settings (
  id           int primary key default 1 check (id = 1),
  venmo_user   text not null default '',
  zelle_name   text not null default '',
  zelle_phone  text not null default '',
  accent       text check (accent ~ '^#[0-9a-fA-F]{6}$')
);
insert into public.bill_settings (id, venmo_user, zelle_name, zelle_phone)
values (1, '', '', '')
on conflict (id) do nothing;
alter table public.bill_settings enable row level security;
drop policy if exists bill_settings_read on public.bill_settings;
create policy bill_settings_read on public.bill_settings for select to anon, authenticated using (true);
revoke insert, update, delete on public.bill_settings from anon, authenticated;
grant select on public.bill_settings to anon, authenticated;


-- Hands out an open unit of a dish one phone at a time, so two people can't grab the same one.
-- p_units is the dish's units in order of preference; returns the unit taken, or null if none are open.
create or replace function public.bill_take_unit(p_bill text, p_units uuid[], p_person uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if not bill_is_open(p_bill) then raise exception 'This bill is finalized'; end if;
  if not exists (select 1 from bill_people where id = p_person and bill_id = p_bill) then
    raise exception 'Unknown person';
  end if;
  perform 1 from bill_items where bill_id = p_bill and id = any(p_units) order by id for update;
  select i.id into u
  from unnest(p_units) with ordinality as t(id, ord)
  join bill_items i on i.id = t.id and i.bill_id = p_bill
  where not exists (select 1 from bill_claims c where c.item_id = i.id)
  order by t.ord limit 1;
  if u is null then return null; end if;
  insert into bill_claims (bill_id, item_id, person_id) values (p_bill, u, p_person) on conflict do nothing;
  return u;
end $$;

grant execute on function public.bill_take_unit(text, uuid[], uuid) to anon, authenticated;

-- ---------- Added in v5: hashed PIN with lockout, locked finalized bills, safer cleanup ----------
set search_path = public, extensions;

alter table public.bill_admin add column if not exists pin_hash text;
alter table public.bill_admin add column if not exists failed int not null default 0;
alter table public.bill_admin add column if not exists locked_until timestamptz;
alter table public.bill_admin alter column create_pin drop not null;
-- Move an existing plain-text PIN to a hash, then forget the plain text
update public.bill_admin set pin_hash = crypt(create_pin, gen_salt('bf')), create_pin = null
  where pin_hash is null and coalesce(create_pin, '') <> '';

-- Checks the PIN. 5 wrong tries locks PIN use for 15 minutes. Never raises, so failures are recorded.
create or replace function public.bill_pin_ok(p_pin text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare a bill_admin;
begin
  select * into a from bill_admin where id = 1 for update;
  if not found or a.pin_hash is null then return false; end if;
  if a.locked_until is not null and a.locked_until > now() then return false; end if;
  if crypt(coalesce(p_pin, ''), a.pin_hash) = a.pin_hash then
    update bill_admin set failed = 0, locked_until = null where id = 1;
    return true;
  end if;
  update bill_admin set
    failed = case when a.failed + 1 >= 5 then 0 else a.failed + 1 end,
    locked_until = case when a.failed + 1 >= 5 then now() + interval '15 minutes' else locked_until end
  where id = 1;
  return false;
end $$;
revoke execute on function public.bill_pin_ok(text) from public, anon, authenticated;

create or replace function public.bill_pin_login(p_pin text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare ok boolean; lu timestamptz;
begin
  ok := bill_pin_ok(p_pin);
  select locked_until into lu from bill_admin where id = 1;
  return json_build_object('ok', ok, 'locked', lu is not null and lu > now(),
    'wait', greatest(0, ceil(extract(epoch from (coalesce(lu, now()) - now())))::int));
end $$;

-- New bills: PIN-checked, host added in the same step, old bills cleaned up
-- (finalized bills where someone still owes are kept up to 180 days)
create or replace function public.bill_create(p_bill text, p_key text, p_title text, p_pin text, p_host_name text, p_host_id uuid) returns text
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not bill_pin_ok(p_pin) then
    return case when (select locked_until from bill_admin where id = 1) > now() then 'locked' else 'wrong_pin' end;
  end if;
  if length(p_bill) < 16 or length(p_key) < 24 then raise exception 'Invalid bill id'; end if;
  delete from bill_bills b
  where (b.created_at < now() - interval '30 days'
         and not (b.status = 'final' and exists (select 1 from bill_people p where p.bill_id = b.id and not p.is_host and not p.paid)))
     or b.created_at < now() - interval '180 days';
  insert into bill_bills (id, title) values (p_bill, coalesce(left(p_title, 60), ''));
  insert into bill_secrets (bill_id, host_key) values (p_bill, p_key);
  if p_host_id is not null then
    insert into bill_people (id, bill_id, name, is_host)
    values (p_host_id, p_bill, coalesce(nullif(left(trim(p_host_name), 40), ''), 'Host'), true);
  end if;
  return 'ok';
end $$;

create or replace function public.bill_host_bills(p_pin text)
returns table (bill_id text, title text, status text, created_at timestamptz, host_key text)
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not bill_pin_ok(p_pin) then return; end if;
  return query
    select b.id, b.title, b.status, b.created_at, s.host_key
    from bill_bills b join bill_secrets s on s.bill_id = b.id
    order by b.created_at desc;
end $$;

drop function if exists public.bill_save_settings(text, jsonb);
create function public.bill_save_settings(p_pin text, p_patch jsonb) returns text
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not bill_pin_ok(p_pin) then return 'wrong_pin'; end if;
  update bill_settings set
    venmo_user  = coalesce(left(p_patch->>'venmo_user', 40), venmo_user),
    zelle_name  = coalesce(left(p_patch->>'zelle_name', 60), zelle_name),
    zelle_phone = coalesce(left(p_patch->>'zelle_phone', 60), zelle_phone),
    accent      = coalesce(p_patch->>'accent', accent)
  where id = 1;
  return 'ok';
end $$;

create or replace function public.bill_delete_item(p_bill text, p_key text, p_item uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  delete from bill_items where id = p_item and bill_id = p_bill;
end $$;

-- Deletes several units in one call (big groups)
create or replace function public.bill_delete_items(p_bill text, p_key text, p_items uuid[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  delete from bill_items where bill_id = p_bill and id = any(p_items);
end $$;

create or replace function public.bill_clear_items(p_bill text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  delete from bill_items where bill_id = p_bill;
end $$;

create or replace function public.bill_remove_person(p_bill text, p_key text, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  delete from bill_people where id = p_person and bill_id = p_bill;
end $$;

-- The host can turn auto-send off for a bill (e.g. while still adding receipts)
alter table public.bill_bills add column if not exists auto_finalize boolean not null default true;
-- The host confirms when every receipt has been added (multi-receipt bills)
alter table public.bill_bills add column if not exists receipts_done boolean not null default false;

-- Coupons / negative lines are shared by everyone, so they never block auto-finalize
create or replace function public.bill_try_finalize(p_bill text) returns int
language plpgsql security definer set search_path = public as $$
declare b bill_bills; wait int;
begin
  select * into b from bill_bills where id = p_bill for update;
  if not found or b.status <> 'open' then return -1; end if;
  if not b.auto_finalize then return -1; end if;
  if not exists (select 1 from bill_items where bill_id = p_bill) then return -1; end if;
  if exists (select 1 from bill_items i where i.bill_id = p_bill and not i.split_all and i.price >= 0
             and not exists (select 1 from bill_claims c where c.item_id = i.id)) then return -1; end if;
  if not exists (select 1 from bill_people where bill_id = p_bill and not is_host) then return -1; end if;
  if exists (select 1 from bill_people where bill_id = p_bill and not is_host and not done) then return -1; end if;
  wait := 30 - floor(extract(epoch from (now() - b.last_activity)))::int;
  if wait > 0 then return wait; end if;
  update bill_bills set status = 'final' where id = p_bill;
  return 0;
end $$;

revoke update (shared) on public.bill_items from anon, authenticated;
grant execute on function
  public.bill_pin_login(text),
  public.bill_create(text, text, text, text, text, uuid),
  public.bill_host_bills(text),
  public.bill_save_settings(text, jsonb),
  public.bill_delete_items(text, text, uuid[])
to anon, authenticated;

-- ---------- Added in v6: several receipts per bill, each with its own payer ----------
-- The bill's own tax/tip/fees and payer_id describe the first receipt; extra receipts live here.
alter table public.bill_bills add column if not exists payer_id uuid references public.bill_people(id) on delete set null;
alter table public.bill_bills add column if not exists receipt_name text not null default '';

create table if not exists public.bill_receipts (
  id          uuid primary key,
  bill_id     text not null references public.bill_bills(id) on delete cascade,
  name        text not null default '',
  position    int not null default 0,
  payer_id    uuid references public.bill_people(id) on delete set null,
  tax_type    text not null default 'dollar'  check (tax_type in ('dollar','percent')),
  tax_value   numeric(10,2) not null default 0,
  tip_type    text not null default 'percent' check (tip_type in ('dollar','percent')),
  tip_value   numeric(10,2) not null default 0,
  fee_type    text not null default 'dollar'  check (fee_type in ('dollar','percent')),
  fee_value   numeric(10,2) not null default 0,
  disc_type   text not null default 'dollar'  check (disc_type in ('dollar','percent')),
  disc_value  numeric(10,2) not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists bill_receipts_bill_idx on public.bill_receipts(bill_id);
alter table public.bill_items add column if not exists receipt_id uuid references public.bill_receipts(id) on delete cascade;

alter table public.bill_receipts enable row level security;
drop policy if exists bill_receipts_read on public.bill_receipts;
create policy bill_receipts_read on public.bill_receipts for select to anon, authenticated using (true);
revoke insert, update, delete on public.bill_receipts from anon, authenticated;
grant select on public.bill_receipts to anon, authenticated;

drop trigger if exists bill_touch_receipts on public.bill_receipts;
create trigger bill_touch_receipts after insert or update or delete on public.bill_receipts for each row execute function public.bill_touch();

-- Finalized bills are locked: only reopening, the name and the color can change until reopened
create or replace function public.bill_update(p_bill text, p_key text, p_patch jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare new_payer uuid;
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill)
     and exists (select 1 from jsonb_object_keys(p_patch) k where k not in ('status', 'title', 'accent', 'receipt_name', 'auto_finalize')) then
    raise exception 'Reopen the bill to make changes';
  end if;
  if p_patch ? 'payer_id' then
    new_payer := nullif(p_patch->>'payer_id', '')::uuid;
    if new_payer is not null and not exists (select 1 from bill_people where id = new_payer and bill_id = p_bill) then
      raise exception 'Payer is not on this bill';
    end if;
  end if;
  update bill_bills set
    title      = case when p_patch ? 'title' then left(coalesce(p_patch->>'title', ''), 60) else title end,
    tax_type   = coalesce(p_patch->>'tax_type', tax_type),
    tax_value  = coalesce((p_patch->>'tax_value')::numeric, tax_value),
    tip_type   = coalesce(p_patch->>'tip_type', tip_type),
    tip_value  = coalesce((p_patch->>'tip_value')::numeric, tip_value),
    fee_type   = coalesce(p_patch->>'fee_type', fee_type),
    fee_value  = coalesce((p_patch->>'fee_value')::numeric, fee_value),
    disc_type  = coalesce(p_patch->>'disc_type', disc_type),
    disc_value = coalesce((p_patch->>'disc_value')::numeric, disc_value),
    accent     = coalesce(p_patch->>'accent', accent),
    rounding   = coalesce(p_patch->>'rounding', rounding),
    status     = coalesce(p_patch->>'status', status),
    receipt_name = case when p_patch ? 'receipt_name' then left(coalesce(p_patch->>'receipt_name', ''), 60) else receipt_name end,
    payer_id   = case when p_patch ? 'payer_id' then new_payer else payer_id end,
    auto_finalize = coalesce((p_patch->>'auto_finalize')::boolean, auto_finalize),
    receipts_done = coalesce((p_patch->>'receipts_done')::boolean, receipts_done)
  where id = p_bill;
end $$;

create or replace function public.bill_add_items(p_bill text, p_key text, p_items jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  insert into bill_items (id, bill_id, name, price, position, split_all, shared, receipt_id)
  select (e->>'id')::uuid, p_bill, left(e->>'name', 80), (e->>'price')::numeric, coalesce((e->>'position')::int, 0),
         coalesce((e->>'split_all')::boolean, false), false, r.id
  from jsonb_array_elements(p_items) e
  left join bill_receipts r on r.id = nullif(e->>'receipt_id', '')::uuid and r.bill_id = p_bill
  on conflict (id) do update
    set name = excluded.name, price = excluded.price, position = excluded.position,
        split_all = excluded.split_all, receipt_id = excluded.receipt_id
    where bill_items.bill_id = p_bill;
end $$;

-- Adds or updates an extra receipt (name, payer, tax, tip, fees, discount)
create or replace function public.bill_save_receipt(p_bill text, p_key text, p_r jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare pay uuid := nullif(p_r->>'payer_id', '')::uuid;
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  if pay is not null and not exists (select 1 from bill_people where id = pay and bill_id = p_bill) then
    raise exception 'Payer is not on this bill';
  end if;
  insert into bill_receipts (id, bill_id, name, position, payer_id, tax_type, tax_value, tip_type, tip_value, fee_type, fee_value, disc_type, disc_value)
  values ((p_r->>'id')::uuid, p_bill, left(coalesce(p_r->>'name', ''), 60), coalesce((p_r->>'position')::int, 0), pay,
          coalesce(p_r->>'tax_type', 'dollar'), coalesce((p_r->>'tax_value')::numeric, 0),
          coalesce(p_r->>'tip_type', 'percent'), coalesce((p_r->>'tip_value')::numeric, 0),
          coalesce(p_r->>'fee_type', 'dollar'), coalesce((p_r->>'fee_value')::numeric, 0),
          coalesce(p_r->>'disc_type', 'dollar'), coalesce((p_r->>'disc_value')::numeric, 0))
  on conflict (id) do update set
    name = excluded.name, position = excluded.position, payer_id = excluded.payer_id,
    tax_type = excluded.tax_type, tax_value = excluded.tax_value, tip_type = excluded.tip_type, tip_value = excluded.tip_value,
    fee_type = excluded.fee_type, fee_value = excluded.fee_value, disc_type = excluded.disc_type, disc_value = excluded.disc_value
  where bill_receipts.bill_id = p_bill;
end $$;

-- Removes an extra receipt and its items
create or replace function public.bill_delete_receipt(p_bill text, p_key text, p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform bill_check_host(p_bill, p_key);
  if not bill_is_open(p_bill) then raise exception 'Reopen the bill to make changes'; end if;
  delete from bill_receipts where id = p_id and bill_id = p_bill;
end $$;

grant execute on function public.bill_save_receipt(text, text, jsonb), public.bill_delete_receipt(text, text, uuid) to anon, authenticated;

-- ---------- Added in v7: one account paying for several people (couples) ----------
alter table public.bill_people add column if not exists seats smallint not null default 1;
alter table public.bill_claims add column if not exists portions smallint;
do $$ begin
  alter table public.bill_people add constraint bill_people_seats_ck check (seats between 1 and 10);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.bill_claims add constraint bill_claims_portions_ck check (portions between 1 and 10);
exception when duplicate_object then null; end $$;
grant insert (id, bill_id, name, seats) on public.bill_people to anon, authenticated;
grant update (done, paid, name, seats) on public.bill_people to anon, authenticated;

-- How many of a person's group shared one item (null = all of them). Only while the bill is open.
create or replace function public.bill_set_portions(p_bill text, p_item uuid, p_person uuid, p_n int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.bill_is_open(p_bill) then raise exception 'This bill is finalized'; end if;
  update public.bill_claims set portions = case when p_n is null then null else greatest(1, least(10, p_n)) end
   where bill_id = p_bill and item_id = p_item and person_id = p_person;
end $$;
revoke all on function public.bill_set_portions(text, uuid, uuid, int) from public;
grant execute on function public.bill_set_portions(text, uuid, uuid, int) to anon, authenticated;

-- ---------- Live updates ----------
do $$
declare t text;
begin
  foreach t in array array['bill_bills','bill_items','bill_people','bill_claims','bill_settings','bill_receipts'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;

-- ---------- Your host PIN ----------
-- First time: replace CHANGE-ME below with your own PIN (at least 4 characters, longer is safer), then Run.
-- Running this file again later without changing it keeps your current PIN.
do $$
declare new_pin text := 'CHANGE-ME';
begin
  if new_pin = 'CHANGE-ME' then
    if exists (select 1 from public.bill_admin where pin_hash is not null) then return; end if;
    raise exception 'Set your host PIN: replace CHANGE-ME at the bottom of this script with at least 4 characters, then Run again.';
  end if;
  if length(new_pin) < 4 then
    raise exception 'Host PIN must be at least 4 characters.';
  end if;
  insert into public.bill_admin (id, create_pin, pin_hash) values (1, null, crypt(new_pin, gen_salt('bf')))
  on conflict (id) do update set pin_hash = excluded.pin_hash, create_pin = null, failed = 0, locked_until = null;
end $$;
