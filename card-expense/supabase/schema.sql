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

-- ===========================================================================
-- v2.1 보완 (2026-12-16)
--   1) 허용 계정 화이트리스트(allowed_emails) + 모든 테이블 RLS에 적용
--   2) 충돌 감지 서버 함수 ce_push_receipt(base_seq) — 기기 시계와 무관하게 서버 seq로 판정
--   3) 보관 대장(archive_manifests) 자동 무효화 트리거 — 보관 후 그 달 지출이 바뀌면 stale
-- 이 절은 여러 번 실행해도 같은 결과가 되도록 작성했습니다.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1) 허용 계정 — 회원가입 자체는 열려 있어도, 허용 목록에 없으면 어떤 행도 읽고 쓸 수 없다.
--    (행 자체는 아무도 조회하지 못하게 정책을 만들지 않고, 판단은 ce_is_allowed() 함수로만 한다)
-- ---------------------------------------------------------------------------
create table if not exists public.allowed_emails (
  email      text        primary key,
  note       text,
  created_at timestamptz not null default now()
);
alter table public.allowed_emails enable row level security;

create or replace function public.ce_is_allowed()
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.allowed_emails a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
grant execute on function public.ce_is_allowed() to authenticated;

insert into public.allowed_emails (email, note) values
  ('leejuseong960117@gmail.com', '이주성 — 앱 계정')
on conflict (email) do nothing;

-- ---------------------------------------------------------------------------
-- 2) 충돌 감지 upsert — 클라이언트가 마지막으로 본 서버 seq(base_seq)를 함께 보낸다.
--    · 그 사이 서버 행이 바뀌었으면(base_seq 불일치) 덮어쓰지 않고 conflict + 현재 행을 돌려준다.
--    · force=true 는 사용자가 '내 것으로 확정'을 고른 경우에만 쓴다.
--    · 같은 내용 재전송은 noop(멱등).
-- ---------------------------------------------------------------------------
create or replace function public.ce_push_receipt(p jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_id    text := nullif(p->>'id', '');
  v_base  bigint := coalesce(nullif(p->>'base_seq', '')::bigint, 0);
  v_force boolean := coalesce(nullif(p->>'force', '')::boolean, false);
  v_upd   timestamptz := coalesce(nullif(p->>'updated_at', '')::timestamptz, now());
  v_del   timestamptz := nullif(p->>'deleted_at', '')::timestamptz;
  cur public.receipts;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if not public.ce_is_allowed() then raise exception 'email not allowed' using errcode = '42501'; end if;
  if v_id is null then raise exception 'id required' using errcode = '22023'; end if;

  select * into cur from public.receipts where user_id = v_uid and id = v_id for update;

  if not found then
    insert into public.receipts (user_id, id, date, month, item_id, bucket, vendor, amount, status,
        pay_method, approval_no, memo, hash, idem, ocr_fields, photo_paths, data, updated_at, deleted_at)
    values (v_uid, v_id,
        coalesce(nullif(p->>'date', '')::date, current_date),
        coalesce(nullif(p->>'month', ''), to_char(current_date, 'YYYY-MM')),
        p->>'item_id', p->>'bucket', p->>'vendor',
        coalesce(nullif(p->>'amount', '')::int, 0),
        coalesce(nullif(p->>'status', ''), 'saved'),
        p->>'pay_method', p->>'approval_no', p->>'memo', p->>'hash', p->>'idem',
        p->'ocr_fields', coalesce(p->'photo_paths', '[]'::jsonb), coalesce(p->'data', '{}'::jsonb),
        v_upd, v_del)
    returning * into cur;
    return jsonb_build_object('status', 'ok', 'row', to_jsonb(cur));
  end if;

  -- 같은 내용을 다시 보낸 경우(응답을 못 받아 재시도) — 아무것도 바꾸지 않는다.
  if cur.updated_at = v_upd
     and cur.deleted_at is not distinct from v_del
     and coalesce(cur.photo_paths, '[]'::jsonb) = coalesce(p->'photo_paths', '[]'::jsonb)
     and coalesce(cur.data, '{}'::jsonb) = coalesce(p->'data', '{}'::jsonb) then
    return jsonb_build_object('status', 'noop', 'row', to_jsonb(cur));
  end if;

  if v_force or v_base = cur.seq then
    update public.receipts set
        date = coalesce(nullif(p->>'date', '')::date, cur.date),
        month = coalesce(nullif(p->>'month', ''), cur.month),
        item_id = p->>'item_id', bucket = p->>'bucket', vendor = p->>'vendor',
        amount = coalesce(nullif(p->>'amount', '')::int, 0),
        status = coalesce(nullif(p->>'status', ''), cur.status),
        pay_method = p->>'pay_method', approval_no = p->>'approval_no', memo = p->>'memo',
        hash = p->>'hash', idem = p->>'idem', ocr_fields = p->'ocr_fields',
        photo_paths = coalesce(p->'photo_paths', '[]'::jsonb),
        data = coalesce(p->'data', '{}'::jsonb),
        updated_at = v_upd, deleted_at = v_del
    where user_id = v_uid and id = v_id
    returning * into cur;
    return jsonb_build_object('status', 'ok', 'row', to_jsonb(cur));
  end if;

  return jsonb_build_object('status', 'conflict', 'row', to_jsonb(cur));
end $$;

grant execute on function public.ce_push_receipt(jsonb) to authenticated;

-- 앱은 직접 insert/update/delete 하지 않는다(위 함수만 통한다) → 충돌 검사를 우회할 수 없다.
revoke insert, update, delete on public.receipts from anon, authenticated;
grant select on public.receipts to authenticated;

-- ---------------------------------------------------------------------------
-- 3) 보관 대장 무효화 — 드라이브 보관(archived_at) 이후 그 달 지출이 추가·수정·삭제되면
--    대장을 자동으로 무효화(stale)한다. 무효화된 달은 사진 정리 대상에서 빠지고 재보관이 필요하다.
-- ---------------------------------------------------------------------------
alter table public.archive_manifests
  add column if not exists invalidated_at  timestamptz,
  add column if not exists stale           boolean not null default false,
  add column if not exists invalid_reason  text,
  add column if not exists photos          jsonb   not null default '[]'::jsonb,
  add column if not exists files           jsonb   not null default '[]'::jsonb,
  add column if not exists app_version     text;

alter table public.photo_prune_queue
  add column if not exists verified_sha256 text,
  add column if not exists drive_file_id   text;

create or replace function public.ce_invalidate_manifest() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid;
  v_month text;
begin
  if tg_op = 'DELETE' then
    v_uid := old.user_id; v_month := old.month;
  else
    v_uid := new.user_id; v_month := new.month;
    -- 달이 바뀐 수정이면 이전 달 대장도 무효화한다
    if tg_op = 'UPDATE' and old.month is distinct from new.month then
      update public.archive_manifests
         set invalidated_at = now(), stale = true,
             invalid_reason = coalesce(invalid_reason, '보관 이후 그 달 지출이 다른 달로 이동')
       where user_id = old.user_id and month = old.month and stale = false;
    end if;
  end if;
  if v_uid is null or v_month is null then return null; end if;
  update public.archive_manifests
     set invalidated_at = now(), stale = true,
         invalid_reason = coalesce(invalid_reason,
           case tg_op when 'INSERT' then '보관 이후 지출 추가'
                      when 'UPDATE' then '보관 이후 지출 수정'
                      else '보관 이후 지출 삭제' end)
   where user_id = v_uid and month = v_month and stale = false;
  return null;
end $$;

drop trigger if exists ce_invalidate_manifest_trg on public.receipts;
create trigger ce_invalidate_manifest_trg
  after insert or update or delete on public.receipts
  for each row execute function public.ce_invalidate_manifest();

-- ---------------------------------------------------------------------------
-- 4) RLS 재적용 — 모든 테이블에 '허용 계정' 조건 추가
-- ---------------------------------------------------------------------------
drop policy if exists receipts_own on public.receipts;
create policy receipts_own on public.receipts
  for select to authenticated
  using (auth.uid() = user_id and public.ce_is_allowed());

drop policy if exists user_settings_own on public.user_settings;
create policy user_settings_own on public.user_settings
  for all to authenticated
  using (auth.uid() = user_id and public.ce_is_allowed())
  with check (auth.uid() = user_id and public.ce_is_allowed());

drop policy if exists learning_rules_own on public.learning_rules;
create policy learning_rules_own on public.learning_rules
  for all to authenticated
  using (auth.uid() = user_id and public.ce_is_allowed())
  with check (auth.uid() = user_id and public.ce_is_allowed());

drop policy if exists archive_manifests_own on public.archive_manifests;
create policy archive_manifests_own on public.archive_manifests
  for all to authenticated
  using (auth.uid() = user_id and public.ce_is_allowed())
  with check (auth.uid() = user_id and public.ce_is_allowed());

drop policy if exists photo_prune_queue_own on public.photo_prune_queue;
create policy photo_prune_queue_own on public.photo_prune_queue
  for all to authenticated
  using (auth.uid() = user_id and public.ce_is_allowed())
  with check (auth.uid() = user_id and public.ce_is_allowed());

drop policy if exists ce_images_select on storage.objects;
create policy ce_images_select on storage.objects
  for select to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text and public.ce_is_allowed());

drop policy if exists ce_images_insert on storage.objects;
create policy ce_images_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text and public.ce_is_allowed());

drop policy if exists ce_images_update on storage.objects;
create policy ce_images_update on storage.objects
  for update to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text and public.ce_is_allowed())
  with check (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text and public.ce_is_allowed());

drop policy if exists ce_images_delete on storage.objects;
create policy ce_images_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'receipt-images' and (storage.foldername(name))[1] = auth.uid()::text and public.ce_is_allowed());

-- ---------------------------------------------------------------------------
-- 5) 가입 자체를 막는 Auth Hook — 대시보드 Authentication → Hooks 에서
--    'Before User Created' 에 이 함수를 지정하면 허용 목록에 없는 이메일의 가입이 거부된다.
--    [2026-12-16 적용 완료] Dashboard → Authentication → Auth Hooks → Before User Created
--    (Type: Postgres function, Schema public, Function ce_before_user_created) 에서 활성화됨.
--    같은 날 Confirm email(이메일 확인)도 켰고, URL Configuration 의 Site URL 을
--    https://leejuseong960117-web.github.io/Jjjjjuuu117/card-expense/ 로 등록했다.
--    검증: 비허용 이메일 가입 시 HTTP 403 '허용되지 않은 이메일입니다…'(가입자 0명).
--    되돌리려면 같은 화면에서 Hook 을 지우고 Confirm email 을 끄면 된다.
-- ---------------------------------------------------------------------------
create or replace function public.ce_before_user_created(event jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(coalesce(event->'user'->>'email', ''));
begin
  if v_email = '' then return '{}'::jsonb; end if;
  if exists (select 1 from public.allowed_emails a where a.email = v_email) then
    return '{}'::jsonb;
  end if;
  return jsonb_build_object('error', jsonb_build_object(
    'http_code', 403, 'message', '허용되지 않은 이메일입니다. 관리자에게 허용 계정 추가를 요청해 주세요.'));
end $$;

-- ===========================================================================
-- v2.3.0 (WorkMate) · CS수당 내역은 별도 테이블을 만들지 않는다
--   지방 출장수당은 한 달에 몇 건뿐인 작은 배열이라 기존 user_settings.settings_json
--   (jsonb)의 allowances 키로 함께 동기화한다 → 스키마 변경·마이그레이션 없음.
--   암호화 백업(buildBackupPayload)에도 같은 키로 들어간다.
--
-- 관리자 메뉴(허용 목록 편집)를 쓰려면 아래 파일을 SQL Editor 에서 한 번 실행한다.
--   supabase/migration_v230_admin.sql  (관리자만 allowed_emails 조회/추가/삭제)
-- ===========================================================================
