alter table public.model_config add column model_profiles jsonb;

create schema if not exists private;

-- Auth assignments take a shared row lock. An update to the profile catalog
-- holds the same row exclusively until its reference check commits.
create function private.check_auth_model_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  profile_id text := new.raw_app_meta_data ->> 'modelProfileId';
  profiles jsonb;
begin
  if profile_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and profile_id is not distinct from (old.raw_app_meta_data ->> 'modelProfileId') then
    return new;
  end if;
  select model_profiles -> 'profiles' into profiles from public.model_config where id = 'global' for share;
  if profiles is null and profile_id = 'default' then
    return new;
  end if;
  if not coalesce(profiles @> jsonb_build_array(jsonb_build_object('id', profile_id)), false) then
    raise exception 'The assigned model profile does not exist.' using errcode = '23503';
  end if;
  return new;
end;
$$;

create function private.check_model_profile_references()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.id = 'global' and new.model_profiles is distinct from old.model_profiles and exists (
    select 1 from auth.users
    where raw_app_meta_data ->> 'modelProfileId' is not null
      and not coalesce(
        new.model_profiles -> 'profiles' @> jsonb_build_array(
          jsonb_build_object('id', raw_app_meta_data ->> 'modelProfileId')
        ), false
      )
  ) then
    raise exception 'An assigned model profile cannot be removed.' using errcode = '23503';
  end if;
  return new;
end;
$$;

revoke all on function private.check_auth_model_profile() from public, anon, authenticated;
revoke all on function private.check_model_profile_references() from public, anon, authenticated;

create trigger check_auth_model_profile
  before insert or update of raw_app_meta_data on auth.users
  for each row execute function private.check_auth_model_profile();

create trigger check_model_profile_references
  before update of model_profiles on public.model_config
  for each row execute function private.check_model_profile_references();
