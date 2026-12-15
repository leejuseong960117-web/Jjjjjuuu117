-- CardExpense v2.0 · Supabase 동기화 스키마 (무료 플랜, Tokyo ap-northeast-1)
-- 이 파일은 재현용 원본입니다. 실제 적용은 Supabase 대시보드 → SQL Editor에서 실행합니다.
-- 포함 내용: 테이블 4개 + 사진 정리 큐 1개, RLS(본인만), 비공개 Storage 버킷 정책, 서버 시각·순번 트리거
-- 주의: 서비스 롤 키·비밀번호 같은 비밀값은 이 파일에 넣지 않습니다. 앱은 publishable(공개) 키 + 사용자 로그인만 씁니다.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1) 지출 내역
--    · id/user_id 복합 PK: 기기에서 만든 id 그대로 사용(멱등 upsert)
--    · updated_at  = 기기가 보낸 논리 시각(충돌 시 최신 우선 LWW 기준)
--    · server_updated_at = 서버가 찍는 권위 시각
--    · seq = 서버가 쓰기마다 새로 매기는 증가 번호 → 다른 기기는 seq > 마지막값 으로 증분만 받는다
--    · deleted_at = tombstone(지우지 않고 표시) → 다른 기기에 삭제가 전파됨
-- ---------------------------------------------------------------------------
create sequence if not exists public.ce_receipts_seq;

create table if not exists public.receipts (
  user_id           uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  id                text        not null,
  seq               bigint      not null default 0,
  date              date        not null,
  month             text        not null,
  item_id           text,
  bucket            text,
  vendor            text,
  amount            integer     not null default 0,
  status            text        not null default 'saved',
  pay_method        text,
  approval_no       text,
  memo              text,
  hash              text,
  idem              text,
  ocr_fields        jsonb,
  photo_paths       jsonb       not null default '[]'::jsonb,   -- Storage 안 사진 경로 목록
  data              jsonb       not null default '{}'::jsonb,   -- 기기 기록의 나머지 필드(무손실 보존)
  updated_at        timestamptz not null default now(),         -- 기기 논리 시각
  server_updated_at timestamptz not null default now(),
  deleted_at        timestamptz,
  primary key (user_id, id)
);

create index if not exists receipts_user_seq_idx  on public.receipts (user_id, seq);
create index if not exists receipts_user_month_idx on public.receipts (user_id, month);
create index if not exists receipts_user_idem_idx  on public.receipts (user_id, idem);

-- ---------------------------------------------------------------------------
-- 2) 기기 설정(작성자·부서·카드 끝4자리·즐겨찾기·월 보정 등)
--    PIN 해시는 기기 잠금 전용이라 동기화하지 않는다(기기마다 따로).
-- ---------------------------------------------------------------------------
create table if not exists public.user_settings (
  user_id       uuid        primary key default auth.uid() references auth.users(id) on delete cascade,
  settings_json jsonb       not null default '{}'::jsonb,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3) 학습 규칙(상호 보정·분류 이력)
-- ---------------------------------------------------------------------------
create table if not exists public.learning_rules (
  user_id       uuid        primary key default auth.uid() references auth.users(id) on delete cascade,
  vendors_json  jsonb       not null default '{}'::jsonb,
  categories_json jsonb     not null default '{}'::jsonb,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 4) 아카이빙 대장(달별 드라이브 보관 기록) — 사진 자동 정리의 전제조건 증거
-- ---------------------------------------------------------------------------
create table if not exists public.archive_manifests (
  id              text        not null,
  user_id         uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  month           text        not null,
  drive_folder_id text,
  receipt_count   integer     not null default 0,
  total_amount    bigint      not null default 0,
  sha256          text,
  archived_at     timestamptz not null default now(),
  photos_pruned_at timestamptz,
  primary key (user_id, month)
);

-- ---------------------------------------------------------------------------
-- 5) 사진 정리 큐(30일 유예) — 실제 삭제 전에 기록을 남긴다
-- ---------------------------------------------------------------------------
create table if not exists public.photo_prune_queue (
  id          text        not null,
  user_id     uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  receipt_id  text        not null,
  photo_path  text        not null,
  requested_at timestamptz not null default now(),
  delete_after timestamptz not null default (now() + interval '30 days'),
  done_at     timestamptz,
  primary key (user_id, id)
);

-- ---------------------------------------------------------------------------
-- 트리거: 쓰기마다 seq를 새로 매기고 server_updated_at을 now()로, user_id는 로그인 사용자로 고정
-- ---------------------------------------------------------------------------
create or replace function public.ce_touch_receipts() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id := coalesce(auth.uid(), new.user_id);
  new.seq := nextval('public.ce_receipts_seq');
  new.server_updated_at := now();
  return new;
end $$;

drop trigger if exists ce_touch_receipts_trg on public.receipts;
create trigger ce_touch_receipts_trg before insert or update on public.receipts
for each row execute function public.ce_touch_receipts();

create or replace function public.ce_touch_settings() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.user_id := coalesce(auth.uid(), new.user_id);
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists ce_touch_settings_trg on public.user_settings;
create trigger ce_touch_settings_trg before insert or update on public.user_settings
for each row execute function public.ce_touch_settings();

drop trigger if exists ce_touch_learning_trg on public.learning_rules;
create trigger ce_touch_learning_trg before insert or update on public.learning_rules
for each row execute function public.ce_touch_settings();

-- ---------------------------------------------------------------------------
-- RLS: 모든 테이블에 본인 행만. 익명(anon)은 어떤 행도 볼 수 없다.
-- ---------------------------------------------------------------------------
alter table public.receipts          enable row level security;
alter table public.user_settings     enable row level security;
alter table public.learning_rules    enable row level security;
alter table public.archive_manifests enable row level security;
alter table public.photo_prune_queue enable row level security;

drop policy if exists receipts_own on public.receipts;
create policy receipts_own on public.receipts
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists user_settings_own on public.user_settings;
create policy user_settings_own on public.user_settings
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists learning_rules_own on public.learning_rules;
create policy learning_rules_own on public.learning_rules
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists archive_manifests_own on public.archive_manifests;
create policy archive_manifests_own on public.archive_manifests
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists photo_prune_queue_own on public.photo_prune_queue;
create policy photo_prune_queue_own on public.photo_prune_queue
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- API 접근 권한(테이블 자동 권한 설정과 별개로 명시)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.receipts          to authenticated;
grant select, insert, update, delete on public.user_settings     to authenticated;
grant select, insert, update, delete on public.learning_rules    to authenticated;
grant select, insert, update, delete on public.archive_manifests to authenticated;
grant select, insert, update, delete on public.photo_prune_queue to authenticated;
grant usage, select on sequence public.ce_receipts_seq to authenticated;

-- ---------------------------------------------------------------------------
-- 비공개 Storage 버킷 + 소유자 전용 정책
--   경로: {user_id}/{receipt_id}/{idx}.jpg
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipt-images', 'receipt-images', false, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false;

drop policy if exists ce_images_select on storage.objects;
create policy ce_images_select on storage.objects
  for select to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists ce_images_insert on storage.objects;
create policy ce_images_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists ce_images_update on storage.objects;
create policy ce_images_update on storage.objects
  for update to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists ce_images_delete on storage.objects;
create policy ce_images_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text);
