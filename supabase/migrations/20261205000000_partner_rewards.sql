-- Partner rewards (ticket #56): travelers spend XP on discounts at partner
-- stores by scanning the store's QR code. Not part of SRS v1.00.
--
-- profiles.xp stays the lifetime total that drives rank and badges. Spending
-- adds to profiles.xp_spent instead, so redeeming never lowers a rank. The
-- spendable balance is xp - xp_spent.

alter table public.profiles
  add column xp_spent integer not null default 0 check (xp_spent >= 0),
  add constraint profiles_xp_spent_within_xp check (xp_spent <= xp);

create table public.partners (
  id text primary key,
  name text not null,
  category text not null,
  description text not null default '',
  address text not null,
  latitude double precision not null,
  longitude double precision not null,
  logo_url text,
  -- What the store's printed QR code encodes. Random, so codes can't be guessed.
  qr_token text not null unique,
  -- How close (meters) a traveler must be to redeem; null turns the check off.
  max_redeem_distance_meters integer check (max_redeem_distance_meters > 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.partner_offers (
  id text primary key,
  partner_id text not null references public.partners (id) on delete cascade,
  title text not null,
  description text not null default '',
  xp_cost integer not null check (xp_cost > 0),
  discount_type text not null check (discount_type in ('percent', 'fixed')),
  discount_value numeric not null check (discount_value > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  check (discount_type <> 'percent' or discount_value <= 100)
);
create index partner_offers_partner_idx on public.partner_offers (partner_id);

create table public.redemptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  partner_id text not null references public.partners (id),
  offer_id text not null references public.partner_offers (id),
  xp_spent integer not null check (xp_spent > 0),
  code text not null,
  -- Sent by the client per confirm tap, so a retried request can't spend twice.
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint redemptions_idempotency unique (user_id, idempotency_key)
);
create index redemptions_user_created_idx on public.redemptions (user_id, created_at desc);

-- One redemption per user, offer and Philippine calendar day (Asia/Manila,
-- UTC+8 without DST, matching phtDate() in src/domain/xp.ts).
create unique index redemptions_one_per_offer_per_day
  on public.redemptions (user_id, offer_id, ((timezone('Asia/Manila', created_at))::date));

-- RLS on with no policies: only the API (secret key) reads or writes these.
-- Partners stay private because qr_token would otherwise be readable with the
-- publishable key, letting anyone redeem without scanning.
alter table public.partners enable row level security;
alter table public.partner_offers enable row level security;
alter table public.redemptions enable row level security;

-- Spend XP and record the redemption in one transaction. Returns
-- {"status": "ok" | "replayed", "redemption", "profile"} or
-- {"status": "insufficient_xp" | "already_redeemed_today"}.
-- A replay returns the key's existing redemption even if it is for another
-- offer; the API compares offer_id and answers 409 idempotency_key_reused.
create or replace function public.redeem_offer(
  p_user_id uuid,
  p_partner_id text,
  p_offer_id text,
  p_xp_cost integer,
  p_code text,
  p_idempotency_key text,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  r public.redemptions;
  p public.profiles;
  violated text;
begin
  select * into r from public.redemptions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    select * into p from public.profiles where id = p_user_id;
    return jsonb_build_object('status', 'replayed', 'redemption', to_jsonb(r), 'profile', to_jsonb(p));
  end if;

  -- A caught exception rolls back everything in this block, so a failed
  -- check never leaves XP spent without a redemption or the reverse.
  begin
    insert into public.redemptions (user_id, partner_id, offer_id, xp_spent, code, idempotency_key, expires_at)
    values (p_user_id, p_partner_id, p_offer_id, p_xp_cost, p_code, p_idempotency_key, p_expires_at)
    returning * into r;

    -- The balance check and the spend are one statement, so two concurrent
    -- redemptions can't both see the same XP as available.
    update public.profiles
    set xp_spent = xp_spent + p_xp_cost
    where id = p_user_id and xp - xp_spent >= p_xp_cost
    returning * into p;

    if not found then
      if not exists (select 1 from public.profiles where id = p_user_id) then
        raise exception 'profile % not found', p_user_id using errcode = 'P0002';
      end if;
      raise exception 'insufficient_xp' using errcode = 'P0001';
    end if;
  exception
    when unique_violation then
      get stacked diagnostics violated = constraint_name;
      if violated = 'redemptions_one_per_offer_per_day' then
        return jsonb_build_object('status', 'already_redeemed_today');
      end if;
      if violated = 'redemptions_idempotency' then
        -- A concurrent request with the same key committed first.
        select * into r from public.redemptions
        where user_id = p_user_id and idempotency_key = p_idempotency_key;
        select * into p from public.profiles where id = p_user_id;
        return jsonb_build_object('status', 'replayed', 'redemption', to_jsonb(r), 'profile', to_jsonb(p));
      end if;
      raise;
    when raise_exception then
      if sqlerrm = 'insufficient_xp' then
        return jsonb_build_object('status', 'insufficient_xp');
      end if;
      raise;
  end;

  return jsonb_build_object('status', 'ok', 'redemption', to_jsonb(r), 'profile', to_jsonb(p));
end;
$$;

-- Functions in public are executable by anon/authenticated by default, which
-- would let clients spend anyone's XP through PostgREST.
revoke execute on function public.redeem_offer(uuid, text, text, integer, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.redeem_offer(uuid, text, text, integer, text, text, timestamptz) to service_role;

-- Demo partners from src/data/seed.ts (fictional stores for testing and the demo).
insert into public.partners (id, name, category, description, address, latitude, longitude, logo_url, qr_token, max_redeem_distance_meters) values
  ('demo-sugbo-kapehan', 'Sugbo Kapehan (Demo Partner)', 'cafe', 'A demo coffee shop near Magellan’s Cross, used to test XP rewards.', 'P. Burgos St., Cebu City (demo location)', 10.29405, 123.90245, null, 'Jh6K3TSQebJOJy5W', 200),
  ('demo-parian-pasalubong', 'Parian Pasalubong (Demo Partner)', 'souvenir', 'A demo souvenir shop in the Parian district, used to test XP rewards.', 'Lopez Jaena St., Parian, Cebu City (demo location)', 10.29872, 123.90436, null, 'SJgWyOxmwbyH641c', 200)
on conflict (id) do nothing;

insert into public.partner_offers (id, partner_id, title, description, xp_cost, discount_type, discount_value) values
  ('demo-kapehan-10-off', 'demo-sugbo-kapehan', '10% off any drink', 'Valid for one drink.', 300, 'percent', 10),
  ('demo-kapehan-50-pesos', 'demo-sugbo-kapehan', '₱50 off a meal', 'Minimum spend of ₱250.', 500, 'fixed', 50),
  ('demo-pasalubong-15-off', 'demo-parian-pasalubong', '15% off pasalubong', 'Valid on one receipt.', 600, 'percent', 15)
on conflict (id) do nothing;
