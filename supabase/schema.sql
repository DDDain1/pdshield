-- ПДн-щит: схема базы Supabase.
-- Выполнить целиком в Supabase → SQL Editor → New query → Run.
-- В базе нет исходных значений ПДн: только сводки по сессиям и события.

-- ---------- Таблицы ----------

create table if not exists public.sessions (
  id               uuid primary key,                        -- генерирует браузер: повторное нажатие не создаёт дубль
  no               bigint generated always as identity unique, -- номер сессии, который видит пользователь
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  is_test          boolean not null default false,          -- учебная запись
  status           text not null default 'masked' check (status in ('masked', 'restored')),
  text_length      integer not null check (text_length between 1 and 50000),
  found_total      integer not null default 0 check (found_total >= 0),       -- уникальных значений замаскировано
  found_by_type    jsonb not null default '{}'::jsonb,       -- {"PHONE": 1, "INN": 2, ...}
  removed_by_user  integer not null default 0 check (removed_by_user >= 0),   -- автоматических находок снято
  added_by_user    integer not null default 0 check (added_by_user >= 0),     -- фрагментов добавлено вручную
  restored_count   integer not null default 0 check (restored_count >= 0),    -- меток возвращено в ответ ИИ
  unknown_labels   integer not null default 0 check (unknown_labels >= 0),    -- неизвестных меток в ответе
  restore_attempts integer not null default 0 check (restore_attempts >= 0)
);

create table if not exists public.events (
  id          uuid primary key,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  session_id  uuid references public.sessions(id) on delete cascade,
  created_at  timestamptz not null default now(),
  is_test     boolean not null default false,
  name        text not null check (name in (
                'page_opened', 'text_checked', 'nothing_found', 'input_error', 'manual_added',
                'masked', 'copied_masked', 'restored', 'restore_failed', 'copied_restored',
                'session_reopened', 'key_deleted')),
  props       jsonb not null default '{}'::jsonb check (octet_length(props::text) < 1000)
);

create index if not exists events_session_idx on public.events (session_id);
create index if not exists events_name_idx on public.events (name, created_at);
create index if not exists sessions_user_idx on public.sessions (user_id, created_at desc);

-- Кто может смотреть панель метрик
create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$ select exists (select 1 from public.admins where user_id = auth.uid()) $$;

grant execute on function public.is_admin() to anon, authenticated;

-- ---------- Права доступа (RLS) ----------

-- Доступ к таблицам через API только у вошедших (в том числе анонимно) пользователей.
-- Какие именно строки им видны, решают политики ниже. У роли anon (не вошёл) доступа нет.
grant select, insert, update, delete on public.sessions to authenticated;
grant select, insert on public.events to authenticated;
grant select on public.admins to authenticated;
revoke all on public.sessions, public.events, public.admins from anon;

alter table public.sessions enable row level security;
alter table public.events   enable row level security;
alter table public.admins   enable row level security;

drop policy if exists "sessions: свои или админ"   on public.sessions;
drop policy if exists "sessions: создать свою"     on public.sessions;
drop policy if exists "sessions: менять свою"      on public.sessions;
drop policy if exists "sessions: удалить свою"     on public.sessions;
drop policy if exists "events: свои или админ"     on public.events;
drop policy if exists "events: создать своё"       on public.events;
drop policy if exists "admins: только себя"        on public.admins;

create policy "sessions: свои или админ" on public.sessions
  for select to authenticated using (user_id = auth.uid() or public.is_admin());
create policy "sessions: создать свою" on public.sessions
  for insert to authenticated with check (user_id = auth.uid());
create policy "sessions: менять свою" on public.sessions
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "sessions: удалить свою" on public.sessions
  for delete to authenticated using (user_id = auth.uid());

create policy "events: свои или админ" on public.events
  for select to authenticated using (user_id = auth.uid() or public.is_admin());
create policy "events: создать своё" on public.events
  for insert to authenticated with check (
    user_id = auth.uid()
    and (session_id is null or exists (
      select 1 from public.sessions s where s.id = session_id and s.user_id = auth.uid()))
  );
-- События не редактируются и не удаляются пользователями: это журнал.

create policy "admins: только себя" on public.admins
  for select to authenticated using (user_id = auth.uid());
-- Добавлять администраторов можно только из панели Supabase (SQL Editor), не из приложения.

-- ---------- После создания администратора ----------
-- 1) Authentication → Users → Add user → Create new user (email + пароль, «Auto Confirm User»).
-- 2) Выполнить, подставив email:
-- insert into public.admins (user_id) select id from auth.users where email = 'АДРЕС_АДМИНА';
