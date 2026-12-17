-- ===========================================================================
-- WorkMate v2.3.0 · 관리자 전용 정책 (allowed_emails)
--
--   앱의 [설정 → 관리자 메뉴]는 이 정책이 적용된 뒤에 동작합니다.
--   Supabase 대시보드 → SQL Editor 에서 이 파일 내용을 한 번 실행하세요.
--   (여러 번 실행해도 같은 결과가 되도록 작성했습니다.)
--
--   · 관리자 이메일(leejuseong960117@gmail.com)로 로그인한 계정만
--     allowed_emails 를 조회(SELECT)·추가(INSERT)·삭제(DELETE)할 수 있습니다.
--   · 다른 계정은 조회 결과가 빈 목록이고, 추가/삭제는 403(권한 없음)으로 막힙니다.
--   · 관리자 본인 행은 서버에서도 지워지지 않습니다(트리거).
-- ===========================================================================

alter table public.allowed_emails enable row level security;

-- 이전 버전에서 같은 이름의 정책이 있으면 지우고 다시 만든다
drop policy if exists ce_allowed_admin_select on public.allowed_emails;
drop policy if exists ce_allowed_admin_insert on public.allowed_emails;
drop policy if exists ce_allowed_admin_delete on public.allowed_emails;

create policy ce_allowed_admin_select on public.allowed_emails
  for select to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'leejuseong960117@gmail.com');

create policy ce_allowed_admin_insert on public.allowed_emails
  for insert to authenticated
  with check (lower(coalesce(auth.jwt() ->> 'email', '')) = 'leejuseong960117@gmail.com');

create policy ce_allowed_admin_delete on public.allowed_emails
  for delete to authenticated
  using (lower(coalesce(auth.jwt() ->> 'email', '')) = 'leejuseong960117@gmail.com');

grant select, insert, delete on public.allowed_emails to authenticated;

-- 관리자 본인 계정은 삭제할 수 없게 서버에서 한 번 더 막는다
create or replace function public.ce_guard_admin_email()
returns trigger
language plpgsql
security definer set search_path = public as $$
begin
  if lower(old.email) = 'leejuseong960117@gmail.com' then
    raise exception '관리자 계정은 삭제할 수 없습니다.' using errcode = '42501';
  end if;
  return old;
end;
$$;

drop trigger if exists ce_allowed_no_admin_delete on public.allowed_emails;
create trigger ce_allowed_no_admin_delete
  before delete on public.allowed_emails
  for each row execute function public.ce_guard_admin_email();

-- 확인용: 아래 select 는 로그인한 사용자 기준으로 실행되므로
--        SQL Editor(관리자 권한)에서는 전체 목록이 보이는 것이 정상입니다.
-- select email, note, created_at from public.allowed_emails order by created_at;
