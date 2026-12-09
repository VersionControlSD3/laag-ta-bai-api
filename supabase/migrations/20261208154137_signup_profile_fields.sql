-- Bug #24: persist nationality and bio from sign-up metadata at profile
-- provisioning time, keeping date_of_birth out of storage (DPA proportionality).
-- terms_accepted_at stays null here and is stamped server-side only by the API
-- (POST /v1/auth/signup or PATCH /v1/me with acceptTerms: true) so untrusted
-- client metadata can never forge consent and Google OAuth accounts still land
-- on /complete-profile.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name, nationality, bio)
  values (
    new.id,
    coalesce(
      left(nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''), 60),
      case when new.raw_app_meta_data ->> 'provider' = 'google' then
        coalesce(
          left(nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''), 60),
          left(nullif(btrim(new.raw_user_meta_data ->> 'name'), ''), 60)
        )
      end,
      'Traveler'
    ),
    left(nullif(btrim(new.raw_user_meta_data ->> 'nationality'), ''), 60),
    left(nullif(btrim(new.raw_user_meta_data ->> 'bio'), ''), 280)
  );
  return new;
end;
$$;

-- Repair email sign-ups created while Bug #24 was active: the /register form
-- already required the Terms checkbox, whereas Google OAuth accounts stay null
-- until they complete /complete-profile.
update public.profiles p
set terms_accepted_at = u.created_at
from auth.users u
where u.id = p.id
  and p.terms_accepted_at is null
  and coalesce(u.raw_app_meta_data ->> 'provider', 'email') = 'email';
