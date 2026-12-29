-- Run once in Supabase: SQL Editor
create table if not exists sg_profiles (
  user_id uuid primary key references auth.users on delete cascade,
  officer_id text unique not null, name text not null, rank text default 'Officer',
  post_id text default 'CP-01', is_head boolean default false, active boolean default true);

create or replace function is_officer() returns boolean language sql stable security definer set search_path=public as
$$ select exists(select 1 from sg_profiles where user_id=auth.uid() and active) $$;
create or replace function is_head() returns boolean language sql stable security definer set search_path=public as
$$ select exists(select 1 from sg_profiles where user_id=auth.uid() and active and is_head) $$;

do $$ declare t text; begin
  foreach t in array array['sg_records','sg_alerts','sg_activity','sg_partners','sg_sightings'] loop
    execute format('drop table if exists %I', t);  -- removes old demo tables and their data
    execute format('create table %I (id text primary key, payload jsonb not null)', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy officers on %I for all to authenticated using (is_officer()) with check (is_officer())', t);
    execute format('alter publication supabase_realtime add table %I', t);
  end loop;
end $$;

-- Public portal: read alerts and partners, submit sightings (cannot read them)
create policy public_read on sg_alerts for select to anon using (true);
create policy public_read on sg_partners for select to anon using (true);
create policy public_report on sg_sightings for insert to anon with check (length(payload::text) < 2000);

alter table sg_profiles enable row level security;
create policy read_profiles on sg_profiles for select to authenticated using (is_officer());
create policy edit_profiles on sg_profiles for update to authenticated
  using (is_officer() and (user_id=auth.uid() or (is_head() and not is_head)));
revoke insert, update, delete on sg_profiles from anon, authenticated;
grant update (name, post_id, active) on sg_profiles to authenticated;

insert into storage.buckets (id,name,public) values ('evidence','evidence',true) on conflict do nothing;
create policy evidence_upload on storage.objects for insert to authenticated
  with check (bucket_id='evidence' and is_officer());

-- After creating users in Authentication > Users (e.g. ka-smg-101@shimogaguard.example):
-- insert into sg_profiles (user_id, officer_id, name, rank, post_id, is_head)
-- select id, 'KA-SMG-101', 'SI Demo Officer', 'Sub-Inspector', 'CP-01', true
-- from auth.users where email='ka-smg-101@shimogaguard.example';
