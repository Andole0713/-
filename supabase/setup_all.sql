-- ==========================================================================
-- 新しい Supabase プロジェクトを、最初から一度に準備する SQL
--   これまでの supabase/migrations/ の SQL（57本）を、古い順に1本にまとめたものです。
--   新しいプロジェクトの SQL Editor に、このファイルの中身をすべて貼り付けて「Run」を押してください。
--   （「破壊的な操作が含まれています」と出たら「Run query」を押して大丈夫です）
--   ※ すでに使っているプロジェクトでは実行しないでください（新しいプロジェクト専用）。
--   ※ 元の SQL を直したときは、このファイルも作り直します（scripts/build_setup_all.py）。
-- ==========================================================================

-- 定期実行（pg_cron）と、サーバーの処理を呼ぶ仕組み（pg_net）を使えるようにする
do $$ begin
  begin create extension if not exists pg_cron with schema pg_catalog; exception when others then raise notice 'pg_cron を有効にできませんでした：%', sqlerrm; end;
  begin create extension if not exists pg_net with schema extensions; exception when others then raise notice 'pg_net を有効にできませんでした：%', sqlerrm; end;
end $$;

-- ==========================================================================
-- 20260926000000_init.sql
-- ==========================================================================
-- オンラインゴルフレッスン 会員サイト 初期スキーマ
-- Supabase の SQL Editor に貼り付けて実行するか、`supabase db push` で適用します。

-- =========================================================
-- テーブル
-- =========================================================

-- 会員プロフィール（auth.users と 1 対 1）
create table public.profiles (
  id                   uuid primary key references auth.users (id) on delete cascade,
  role                 text not null default 'member' check (role in ('member', 'admin')),
  name                 text not null default '',
  email                text,
  plan                 text check (plan in ('SUBSCRIPTION', 'YOUCAN')),
  goal                 text not null default '',
  best_score           integer check (best_score between 40 and 200),
  avg_score            integer check (avg_score between 40 and 200),
  theme                text not null default '',
  clubs                text[] not null default '{}' check (cardinality(clubs) <= 30 and char_length(array_to_string(clubs, '')) <= 600), -- Myクラブセッティング
  next_meeting_at      timestamptz,             -- 次回の面談日時（管理者が設定）
  access_until         date,                    -- 利用期限（LINE・電話で申し込んだ会員用。管理者が設定）
  stripe_customer_id   text unique,
  subscription_id      text,
  subscription_status  text not null default 'none',
  current_period_end   timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- 今週の練習課題
create table public.tasks (
  id          uuid primary key default gen_random_uuid(),
  member_id   uuid not null references public.profiles (id) on delete cascade,
  title       text not null check (char_length(title) between 1 and 100),
  detail      text not null default '' check (char_length(detail) <= 200),
  sort_order  integer not null default 0,
  done        boolean not null default false,
  created_at  timestamptz not null default now()
);
create index tasks_member_idx on public.tasks (member_id, sort_order);

-- 動画提出（会員ページから直接アップロード。ファイルは Storage の swing-videos に保存）
create table public.submissions (
  id               uuid primary key default gen_random_uuid(),
  member_id        uuid not null references public.profiles (id) on delete cascade,
  -- Storage 上のパス：「会員ID/ファイル名」
  video_path       text not null check (video_path ~ '^[0-9a-f-]{36}/[A-Za-z0-9._-]{1,120}$'),
  -- 保存期間（3か月）を過ぎて動画ファイルを削除した日時
  video_deleted_at timestamptz,
  club         text not null default '' check (char_length(club) <= 30),
  angle        text not null default '' check (char_length(angle) <= 30),
  question     text not null default '' check (char_length(question) <= 2000),
  status       text not null default 'pending' check (status in ('pending', 'reviewed')),
  created_at   timestamptz not null default now()
);
create index submissions_member_idx on public.submissions (member_id, created_at desc);
create index submissions_pending_idx on public.submissions (created_at) where status = 'pending';

-- レッスン（コーチからの診断・フィードバック）
create table public.lessons (
  id             uuid primary key default gen_random_uuid(),
  member_id      uuid not null references public.profiles (id) on delete cascade,
  submission_id  uuid references public.submissions (id) on delete set null,
  lesson_date    date not null default current_date,
  title          text not null check (char_length(title) between 1 and 100),
  point          text not null default '' check (char_length(point) <= 300),
  feedback       text not null default '' check (char_length(feedback) <= 5000),
  practice       text not null default '' check (char_length(practice) <= 2000),
  video_url      text check (
    video_url is null or
    video_url ~ '^https://(www\.|m\.)?(youtube\.com/(watch\?v=|shorts/|live/)|youtu\.be/)[A-Za-z0-9_-]{11}'
  ),
  created_at     timestamptz not null default now()
);
create index lessons_member_idx on public.lessons (member_id, lesson_date desc, created_at desc);

-- =========================================================
-- ヘルパー関数
-- =========================================================

-- ログイン中のユーザーが管理者かどうか（RLS から呼ぶため security definer）
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

-- ログイン中のユーザーが有効な契約中かどうか
create or replace function public.has_active_subscription()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and (subscription_status in ('active', 'trialing') or access_until >= current_date)
  );
$$;

-- サービスロール（Edge Function / Stripe Webhook）からの操作かどうか
create or replace function public.is_service_role()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(auth.role(), '') = 'service_role'
      or current_user in ('postgres', 'supabase_admin', 'service_role');
$$;

-- =========================================================
-- トリガー
-- =========================================================

-- 新規登録時にプロフィールを自動作成
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, name)
  values (
    new.id,
    new.email,
    left(coalesce(new.raw_user_meta_data ->> 'name', ''), 50)
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 会員が自分のプロフィールを更新するときに、変更できる項目を制限する
-- （権限・プラン・契約状態は管理者か Stripe Webhook だけが変更できる）
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_service_role() then
    new.updated_at := now();
    return new;
  end if;

  if public.is_admin() then
    -- 管理者でも Stripe 関連の項目は変更不可（Webhook と食い違わないように）
    if new.stripe_customer_id  is distinct from old.stripe_customer_id
    or new.subscription_id     is distinct from old.subscription_id
    or new.subscription_status is distinct from old.subscription_status
    or new.current_period_end  is distinct from old.current_period_end then
      raise exception '契約情報は Stripe からのみ更新できます';
    end if;
    -- 自分自身の管理者権限は外せない（管理者不在の事故防止）
    if old.id = auth.uid() and new.role is distinct from old.role then
      raise exception '自分の権限は変更できません';
    end if;
    new.updated_at := now();
    return new;
  end if;

  -- 一般会員：名前のみ変更可
  if new.id                  is distinct from old.id
  or new.role                is distinct from old.role
  or new.email               is distinct from old.email
  or new.plan                is distinct from old.plan
  or new.goal                is distinct from old.goal
  or new.best_score          is distinct from old.best_score
  or new.avg_score           is distinct from old.avg_score
  or new.theme               is distinct from old.theme
  or new.next_meeting_at     is distinct from old.next_meeting_at
  or new.access_until        is distinct from old.access_until
  or new.stripe_customer_id  is distinct from old.stripe_customer_id
  or new.subscription_id     is distinct from old.subscription_id
  or new.subscription_status is distinct from old.subscription_status
  or new.current_period_end  is distinct from old.current_period_end
  or new.created_at          is distinct from old.created_at then
    raise exception '変更できない項目が含まれています';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger guard_profile_update
  before update on public.profiles
  for each row execute function public.guard_profile_update();

-- 会員は課題の「完了」だけ切り替えられる
create or replace function public.guard_task_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_service_role() or public.is_admin() then
    return new;
  end if;
  if new.id         is distinct from old.id
  or new.member_id  is distinct from old.member_id
  or new.title      is distinct from old.title
  or new.detail     is distinct from old.detail
  or new.sort_order is distinct from old.sort_order
  or new.created_at is distinct from old.created_at then
    raise exception '課題の内容は変更できません';
  end if;
  return new;
end;
$$;

create trigger guard_task_update
  before update on public.tasks
  for each row execute function public.guard_task_update();

-- =========================================================
-- 行レベルセキュリティ（RLS）
-- =========================================================

alter table public.profiles    enable row level security;
alter table public.tasks       enable row level security;
alter table public.submissions enable row level security;
alter table public.lessons     enable row level security;

-- profiles
create policy "profiles: 本人と管理者は閲覧可" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

create policy "profiles: 本人と管理者は更新可" on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check (id = auth.uid() or public.is_admin());

-- tasks
create policy "tasks: 本人と管理者は閲覧可" on public.tasks
  for select to authenticated
  using (member_id = auth.uid() or public.is_admin());

create policy "tasks: 本人は完了切替、管理者は編集可" on public.tasks
  for update to authenticated
  using (member_id = auth.uid() or public.is_admin())
  with check (member_id = auth.uid() or public.is_admin());

create policy "tasks: 管理者は追加可" on public.tasks
  for insert to authenticated
  with check (public.is_admin());

create policy "tasks: 管理者は削除可" on public.tasks
  for delete to authenticated
  using (public.is_admin());

-- submissions
create policy "submissions: 本人と管理者は閲覧可" on public.submissions
  for select to authenticated
  using (member_id = auth.uid() or public.is_admin());

create policy "submissions: 契約中の本人は提出可" on public.submissions
  for insert to authenticated
  with check (
    member_id = auth.uid()
    and split_part(video_path, '/', 1) = auth.uid()::text
    and status = 'pending'
    and video_deleted_at is null
    and public.has_active_subscription()
  );

create policy "submissions: 管理者は更新可" on public.submissions
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "submissions: 管理者は削除可" on public.submissions
  for delete to authenticated
  using (public.is_admin());

-- lessons
create policy "lessons: 本人と管理者は閲覧可" on public.lessons
  for select to authenticated
  using (member_id = auth.uid() or public.is_admin());

create policy "lessons: 管理者は追加可" on public.lessons
  for insert to authenticated
  with check (public.is_admin());

create policy "lessons: 管理者は更新可" on public.lessons
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "lessons: 管理者は削除可" on public.lessons
  for delete to authenticated
  using (public.is_admin());

-- 未ログイン（anon）からは一切アクセスさせない
revoke all on public.profiles, public.tasks, public.submissions, public.lessons from anon;
revoke execute on function public.is_admin(), public.has_active_subscription() from anon, public;
grant execute on function public.is_admin(), public.has_active_subscription() to authenticated, service_role;

-- =========================================================
-- 動画の保存場所（Storage）
-- =========================================================

-- 非公開のバケット。ファイルは「会員ID/ファイル名」に保存する。
-- 1本あたりの容量上限は設けない（Supabase の「Upload file size limit」の範囲内）。
insert into storage.buckets (id, name, public)
values ('swing-videos', 'swing-videos', false)
on conflict (id) do nothing;

create policy "swing-videos: 本人がアップロード" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'swing-videos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.has_active_subscription()
  );

create policy "swing-videos: 本人と管理者が閲覧" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'swing-videos'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

create policy "swing-videos: 管理者が削除" on storage.objects
  for delete to authenticated
  using (bucket_id = 'swing-videos' and public.is_admin());

-- 3か月を過ぎた動画の一覧（自動削除の処理 purge-old-videos が使う）
create index submissions_video_expiry_idx on public.submissions (created_at) where video_deleted_at is null;

-- ==========================================================================
-- 20261004000000_my_clubs.sql
-- ==========================================================================
-- Myクラブセッティング：会員が自分の使っているクラブを登録し、動画提出のときに選べるようにする
-- すでに初期設定（20260926000000_init.sql）を実行したデータベースでは、このファイルを SQL Editor で実行してください。
-- 何度実行しても問題ありません。

alter table public.profiles add column if not exists clubs text[] not null default '{}';

alter table public.profiles drop constraint if exists profiles_clubs_check;
alter table public.profiles add constraint profiles_clubs_check
  check (cardinality(clubs) <= 30 and char_length(array_to_string(clubs, '')) <= 600);

-- 会員本人がプロフィールを更新するときの制限（guard_profile_update）は、
-- 変更できない項目を個別に列挙しているため、clubs は本人が自由に変更できます。

-- ==========================================================================
-- 20261005000000_extra_submissions.sql
-- ==========================================================================
-- 動画提出の本数制限と、追加本数（LINE で申し込み → コーチが許可）
-- サブスクリプション制は毎月2本まで。3本目以降は、コーチが会員詳細の「今月の追加本数」を増やすと送れるようになります。
-- すでに初期設定を実行したデータベースでは、このファイルを SQL Editor で実行してください。何度実行しても問題ありません。

-- 追加本数と、その追加が有効な月（月が変わると自動で 0 本扱い）
alter table public.profiles add column if not exists extra_submissions integer not null default 0;
alter table public.profiles add column if not exists extra_submissions_month date;
alter table public.profiles drop constraint if exists profiles_extra_submissions_check;
alter table public.profiles add constraint profiles_extra_submissions_check check (extra_submissions between 0 and 20);

-- 今月まだ動画を送れるかどうか（月の区切りは日本時間）
-- 毎月の本数（2本）は app/config.js の monthly.submissions と合わせてください。
create or replace function public.can_submit_video()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and (p.subscription_status in ('active', 'trialing') or p.access_until >= current_date)
      and (
        p.plan is distinct from 'SUBSCRIPTION'
        or (
          select count(*) from public.submissions s
          where s.member_id = p.id
            and s.created_at >= (date_trunc('month', now() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo')
        ) < 2 + case
              when p.extra_submissions_month = date_trunc('month', now() at time zone 'Asia/Tokyo')::date
              then p.extra_submissions else 0 end
      )
  );
$$;

revoke execute on function public.can_submit_video() from anon, public;
grant execute on function public.can_submit_video() to authenticated, service_role;

-- 提出とアップロードの条件を「契約中」から「契約中かつ今月の本数が残っている」に変更
drop policy if exists "submissions: 契約中の本人は提出可" on public.submissions;
create policy "submissions: 契約中の本人は提出可" on public.submissions
  for insert to authenticated
  with check (
    member_id = auth.uid()
    and split_part(video_path, '/', 1) = auth.uid()::text
    and status = 'pending'
    and video_deleted_at is null
    and public.can_submit_video()
  );

drop policy if exists "swing-videos: 本人がアップロード" on storage.objects;
create policy "swing-videos: 本人がアップロード" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'swing-videos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.can_submit_video()
  );

-- 追加本数は会員本人が変更できないようにする
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_service_role() then
    new.updated_at := now();
    return new;
  end if;

  if public.is_admin() then
    -- 管理者でも Stripe 関連の項目は変更不可（Webhook と食い違わないように）
    if new.stripe_customer_id  is distinct from old.stripe_customer_id
    or new.subscription_id     is distinct from old.subscription_id
    or new.subscription_status is distinct from old.subscription_status
    or new.current_period_end  is distinct from old.current_period_end then
      raise exception '契約情報は Stripe からのみ更新できます';
    end if;
    -- 自分自身の管理者権限は外せない（管理者不在の事故防止）
    if old.id = auth.uid() and new.role is distinct from old.role then
      raise exception '自分の権限は変更できません';
    end if;
    new.updated_at := now();
    return new;
  end if;

  -- 一般会員：名前・Myクラブセッティングのみ変更可
  if new.id                      is distinct from old.id
  or new.role                    is distinct from old.role
  or new.email                   is distinct from old.email
  or new.plan                    is distinct from old.plan
  or new.goal                    is distinct from old.goal
  or new.best_score              is distinct from old.best_score
  or new.avg_score               is distinct from old.avg_score
  or new.theme                   is distinct from old.theme
  or new.next_meeting_at         is distinct from old.next_meeting_at
  or new.access_until            is distinct from old.access_until
  or new.extra_submissions       is distinct from old.extra_submissions
  or new.extra_submissions_month is distinct from old.extra_submissions_month
  or new.stripe_customer_id      is distinct from old.stripe_customer_id
  or new.subscription_id         is distinct from old.subscription_id
  or new.subscription_status     is distinct from old.subscription_status
  or new.current_period_end      is distinct from old.current_period_end
  or new.created_at              is distinct from old.created_at then
    raise exception '変更できない項目が含まれています';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- ==========================================================================
-- 20261006000000_member_experience.sql
-- ==========================================================================
-- 会員ページを使いやすくするための追加
--   ・レッスンの「NEW」表示（会員が開いた日時）
--   ・次回までの練習のチェック
--   ・メールでのお知らせ（レッスン到着・面談の前日）
--   ・初回ログイン時の使い方ガイド
-- すでに初期設定を実行したデータベースでは、このファイルを SQL Editor で実行してください。何度実行しても問題ありません。

alter table public.lessons add column if not exists read_at timestamptz;               -- 会員が初めて開いた日時（空なら NEW）
alter table public.lessons add column if not exists practice_done smallint[] not null default '{}'; -- チェック済みの練習（1行目 = 0）

alter table public.profiles add column if not exists email_notify boolean not null default true;  -- お知らせメールを受け取る
alter table public.profiles add column if not exists onboarded_at timestamptz;                    -- 使い方ガイドを見た日時
alter table public.profiles add column if not exists meeting_reminded_for timestamptz;            -- 前日のお知らせを送った面談日時（二重送信防止）

-- 会員がレッスンを開いたときに「既読」にする（本人のレッスンだけ。最初の1回だけ記録）
create or replace function public.mark_lesson_read(p_lesson uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.lessons set read_at = now()
  where id = p_lesson and member_id = auth.uid() and read_at is null;
$$;

-- 会員が「次回までの練習」の1行をチェック／チェック解除する（本人のレッスンだけ）
create or replace function public.set_practice_done(p_lesson uuid, p_index integer, p_done boolean)
returns smallint[]
language sql
security definer
set search_path = ''
as $$
  update public.lessons
  set practice_done = case
    when p_done then (select coalesce(array_agg(distinct x order by x), '{}') from unnest(practice_done || p_index::smallint) x)
    else array_remove(practice_done, p_index::smallint) end
  where id = p_lesson and member_id = auth.uid() and p_index between 0 and 49
  returning practice_done;
$$;

revoke execute on function public.mark_lesson_read(uuid), public.set_practice_done(uuid, integer, boolean) from anon, public;
grant execute on function public.mark_lesson_read(uuid), public.set_practice_done(uuid, integer, boolean) to authenticated;

-- 会員が変更できる項目：名前・Myクラブセッティング・お知らせメールの設定・使い方ガイドの表示済み
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_service_role() then
    new.updated_at := now();
    return new;
  end if;

  if public.is_admin() then
    -- 管理者でも Stripe 関連の項目は変更不可（Webhook と食い違わないように）
    if new.stripe_customer_id  is distinct from old.stripe_customer_id
    or new.subscription_id     is distinct from old.subscription_id
    or new.subscription_status is distinct from old.subscription_status
    or new.current_period_end  is distinct from old.current_period_end then
      raise exception '契約情報は Stripe からのみ更新できます';
    end if;
    -- 自分自身の管理者権限は外せない（管理者不在の事故防止）
    if old.id = auth.uid() and new.role is distinct from old.role then
      raise exception '自分の権限は変更できません';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if new.id                      is distinct from old.id
  or new.role                    is distinct from old.role
  or new.email                   is distinct from old.email
  or new.plan                    is distinct from old.plan
  or new.goal                    is distinct from old.goal
  or new.best_score              is distinct from old.best_score
  or new.avg_score               is distinct from old.avg_score
  or new.theme                   is distinct from old.theme
  or new.next_meeting_at         is distinct from old.next_meeting_at
  or new.meeting_reminded_for    is distinct from old.meeting_reminded_for
  or new.access_until            is distinct from old.access_until
  or new.extra_submissions       is distinct from old.extra_submissions
  or new.extra_submissions_month is distinct from old.extra_submissions_month
  or new.stripe_customer_id      is distinct from old.stripe_customer_id
  or new.subscription_id         is distinct from old.subscription_id
  or new.subscription_status     is distinct from old.subscription_status
  or new.current_period_end      is distinct from old.current_period_end
  or new.created_at              is distinct from old.created_at then
    raise exception '変更できない項目が含まれています';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- ==========================================================================
-- 20261007000000_drills.sql
-- ==========================================================================
-- ドリル動画
--   ・コーチが作ったドリル（動画ファイル または YouTube）を「ドリル集」として保存し、何人の会員にも使い回せる
--   ・レッスンにドリルを付けると、会員ページの「ドリル」にたまっていく
--   ・ドリルは自動では削除しない。会員が見られるのは契約中（利用期限内）だけ
-- すでに初期設定を実行したデータベースでは、このファイルを SQL Editor で実行してください。何度実行しても問題ありません。

create table if not exists public.drills (
  id          uuid primary key default gen_random_uuid(),
  title       text not null check (char_length(title) between 1 and 100),
  description text not null default '' check (char_length(description) <= 1000),
  -- 動画ファイル（Storage の drill-videos に保存。パスは「drills/ファイル名」）
  video_path  text check (video_path is null or video_path ~ '^drills/[A-Za-z0-9._-]{1,120}$'),
  -- または YouTube のリンク
  video_url   text check (
    video_url is null or
    video_url ~ '^https://(www\.|m\.)?(youtube\.com/(watch\?v=|shorts/|live/)|youtu\.be/)[A-Za-z0-9_-]{11}'
  ),
  created_at  timestamptz not null default now(),
  constraint drills_has_video check (video_path is not null or video_url is not null)
);
create index if not exists drills_created_idx on public.drills (created_at desc);

-- どのレッスンにどのドリルを付けたか
create table if not exists public.lesson_drills (
  lesson_id  uuid not null references public.lessons (id) on delete cascade,
  drill_id   uuid not null references public.drills (id) on delete cascade,
  sort_order integer not null default 0,
  primary key (lesson_id, drill_id)
);
create index if not exists lesson_drills_drill_idx on public.lesson_drills (drill_id);

-- ログイン中の会員に、このドリルが届いていて、かつ契約中か
create or replace function public.can_view_drill(p_drill uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_active_subscription() and exists (
    select 1 from public.lesson_drills ld
    join public.lessons l on l.id = ld.lesson_id
    where ld.drill_id = p_drill and l.member_id = auth.uid()
  );
$$;

-- 動画ファイルのパスから同じ判定をする（Storage の閲覧権限で使う）
create or replace function public.can_view_drill_file(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.drills d
    where d.video_path = p_path and public.can_view_drill(d.id)
  );
$$;

revoke execute on function public.can_view_drill(uuid), public.can_view_drill_file(text) from anon, public;
grant execute on function public.can_view_drill(uuid), public.can_view_drill_file(text) to authenticated;

alter table public.drills        enable row level security;
alter table public.lesson_drills enable row level security;

drop policy if exists "drills: 管理者と、届いている契約中の会員は閲覧可" on public.drills;
create policy "drills: 管理者と、届いている契約中の会員は閲覧可" on public.drills
  for select to authenticated
  using (public.is_admin() or public.can_view_drill(id));

drop policy if exists "drills: 管理者は追加・更新・削除可" on public.drills;
create policy "drills: 管理者は追加・更新・削除可" on public.drills
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "lesson_drills: 本人と管理者は閲覧可" on public.lesson_drills;
create policy "lesson_drills: 本人と管理者は閲覧可" on public.lesson_drills
  for select to authenticated
  using (
    public.is_admin()
    or exists (select 1 from public.lessons l where l.id = lesson_id and l.member_id = auth.uid())
  );

drop policy if exists "lesson_drills: 管理者は追加・更新・削除可" on public.lesson_drills;
create policy "lesson_drills: 管理者は追加・更新・削除可" on public.lesson_drills
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

revoke all on public.drills, public.lesson_drills from anon;

-- ドリル動画の保存場所（非公開）
insert into storage.buckets (id, name, public)
values ('drill-videos', 'drill-videos', false)
on conflict (id) do nothing;

drop policy if exists "drill-videos: 管理者がアップロード" on storage.objects;
create policy "drill-videos: 管理者がアップロード" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'drill-videos' and public.is_admin());

drop policy if exists "drill-videos: 管理者と、届いている契約中の会員が閲覧" on storage.objects;
create policy "drill-videos: 管理者と、届いている契約中の会員が閲覧" on storage.objects
  for select to authenticated
  using (bucket_id = 'drill-videos' and (public.is_admin() or public.can_view_drill_file(name)));

drop policy if exists "drill-videos: 管理者が削除" on storage.objects;
create policy "drill-videos: 管理者が削除" on storage.objects
  for delete to authenticated
  using (bucket_id = 'drill-videos' and public.is_admin());

-- ==========================================================================
-- 20261008000000_roadmap.sql
-- ==========================================================================
-- ドリルの定期公開（ロードマップ）
--   ・入会時の初回カウンセリングで、会員ごとに12か月分（月数は自由）の計画を作る
--   ・各月の「公開日」になると、その月のドリルが会員ページに自動で公開される（日本時間）
--   ・管理者はいつでも、テーマ・ドリル・公開日の変更、順番の入れ替え、追加・削除、前倒し公開ができる
-- 先に 20261007000000_drills.sql を実行してください。何度実行しても問題ありません。

create table if not exists public.roadmap_items (
  id           uuid primary key default gen_random_uuid(),
  member_id    uuid not null references public.profiles (id) on delete cascade,
  publish_on   date not null,                                                   -- 公開日
  theme        text not null default '' check (char_length(theme) <= 100),      -- その月のテーマ・目標
  drill_id     uuid references public.drills (id) on delete set null,           -- その月のドリル（ドリル集から選ぶ）
  note         text not null default '' check (char_length(note) <= 1000),      -- 会員へのひとこと
  published_at timestamptz,                                                     -- 公開日より前に手動で公開した日時
  created_at   timestamptz not null default now()
);
create index if not exists roadmap_items_member_idx on public.roadmap_items (member_id, publish_on);

-- 会員に公開済みかどうか（公開日が来た、または手動で公開した）
create or replace function public.roadmap_is_open(p_publish_on date, p_published_at timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_published_at is not null or p_publish_on <= (now() at time zone 'Asia/Tokyo')::date;
$$;

-- ドリルを見られる条件に「ロードマップで公開済み」を追加
create or replace function public.can_view_drill(p_drill uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_active_subscription() and (
    exists (
      select 1 from public.lesson_drills ld
      join public.lessons l on l.id = ld.lesson_id
      where ld.drill_id = p_drill and l.member_id = auth.uid()
    )
    or exists (
      select 1 from public.roadmap_items r
      where r.drill_id = p_drill and r.member_id = auth.uid()
        and public.roadmap_is_open(r.publish_on, r.published_at)
    )
  );
$$;

alter table public.roadmap_items enable row level security;

-- 会員は自分のロードマップ（まだ公開前の月のテーマも含む）を見られる。ドリルの中身は公開日まで見られない
drop policy if exists "roadmap: 本人と管理者は閲覧可" on public.roadmap_items;
create policy "roadmap: 本人と管理者は閲覧可" on public.roadmap_items
  for select to authenticated
  using (member_id = auth.uid() or public.is_admin());

drop policy if exists "roadmap: 管理者は追加・更新・削除可" on public.roadmap_items;
create policy "roadmap: 管理者は追加・更新・削除可" on public.roadmap_items
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

revoke all on public.roadmap_items from anon;

-- ==========================================================================
-- 20261009000000_roadmap_extras.sql
-- ==========================================================================
-- ロードマップの追加機能
--   ・ドリルの「練習した」記録（日ごと）
--   ・月ごとのふり返り（会員が書く）
--   ・ロードマップのゴール（管理者が設定）
--   ・公開されたドリルの未読（NEW）表示
-- 先に 20261008000000_roadmap.sql を実行してください。何度実行しても問題ありません。

-- 未読（会員がドリルのページで見た日時）
alter table public.roadmap_items add column if not exists seen_at timestamptz;

-- 会員がドリルのページを開いたら、公開済みの月をすべて既読にする
create or replace function public.mark_roadmap_seen()
returns void
language sql
security definer
set search_path = ''
as $$
  update public.roadmap_items set seen_at = now()
  where member_id = auth.uid() and seen_at is null
    and public.roadmap_is_open(publish_on, published_at);
$$;
revoke execute on function public.mark_roadmap_seen() from anon, public;
grant execute on function public.mark_roadmap_seen() to authenticated;

-- 会員が記録できるのは「自分の・公開済みの月」で「契約中」のときだけ
create or replace function public.can_log_roadmap(p_item uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_active_subscription() and exists (
    select 1 from public.roadmap_items r
    where r.id = p_item and r.member_id = auth.uid()
      and public.roadmap_is_open(r.publish_on, r.published_at)
  );
$$;
revoke execute on function public.can_log_roadmap(uuid) from anon, public;
grant execute on function public.can_log_roadmap(uuid) to authenticated;

-- 練習した日
create table if not exists public.roadmap_practice (
  item_id      uuid not null references public.roadmap_items (id) on delete cascade,
  member_id    uuid not null references public.profiles (id) on delete cascade,
  practiced_on date not null,
  created_at   timestamptz not null default now(),
  primary key (item_id, practiced_on)
);
create index if not exists roadmap_practice_member_idx on public.roadmap_practice (member_id);

-- 月ごとのふり返り
create table if not exists public.roadmap_reflections (
  item_id    uuid primary key references public.roadmap_items (id) on delete cascade,
  member_id  uuid not null references public.profiles (id) on delete cascade,
  body       text not null default '' check (char_length(body) <= 1000),
  updated_at timestamptz not null default now()
);

-- ロードマップのゴール（会員ごとに1つ）
create table if not exists public.roadmap_goals (
  member_id  uuid primary key references public.profiles (id) on delete cascade,
  goal       text not null default '' check (char_length(goal) <= 100),
  updated_at timestamptz not null default now()
);

alter table public.roadmap_practice    enable row level security;
alter table public.roadmap_reflections enable row level security;
alter table public.roadmap_goals       enable row level security;

drop policy if exists "roadmap_practice: 本人と管理者は閲覧可" on public.roadmap_practice;
create policy "roadmap_practice: 本人と管理者は閲覧可" on public.roadmap_practice
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "roadmap_practice: 本人が記録" on public.roadmap_practice;
create policy "roadmap_practice: 本人が記録" on public.roadmap_practice
  for insert to authenticated
  with check (
    member_id = auth.uid() and public.can_log_roadmap(item_id)
    and practiced_on <= (now() at time zone 'Asia/Tokyo')::date
    and practiced_on >= (now() at time zone 'Asia/Tokyo')::date - 1
  );
drop policy if exists "roadmap_practice: 本人が取り消し" on public.roadmap_practice;
create policy "roadmap_practice: 本人が取り消し" on public.roadmap_practice
  for delete to authenticated using (member_id = auth.uid());

drop policy if exists "roadmap_reflections: 本人と管理者は閲覧可" on public.roadmap_reflections;
create policy "roadmap_reflections: 本人と管理者は閲覧可" on public.roadmap_reflections
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "roadmap_reflections: 本人が書く" on public.roadmap_reflections;
create policy "roadmap_reflections: 本人が書く" on public.roadmap_reflections
  for insert to authenticated with check (member_id = auth.uid() and public.can_log_roadmap(item_id));
drop policy if exists "roadmap_reflections: 本人が書き直す" on public.roadmap_reflections;
create policy "roadmap_reflections: 本人が書き直す" on public.roadmap_reflections
  for update to authenticated
  using (member_id = auth.uid())
  with check (member_id = auth.uid() and public.can_log_roadmap(item_id));

drop policy if exists "roadmap_goals: 本人と管理者は閲覧可" on public.roadmap_goals;
create policy "roadmap_goals: 本人と管理者は閲覧可" on public.roadmap_goals
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "roadmap_goals: 管理者が設定" on public.roadmap_goals;
create policy "roadmap_goals: 管理者が設定" on public.roadmap_goals
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.roadmap_practice, public.roadmap_reflections, public.roadmap_goals from anon;

-- ==========================================================================
-- 20261010000000_roadmap_unpublish.sql
-- ==========================================================================
-- ロードマップ：公開したドリルの取り消し
--   hidden = true の月は、公開日を過ぎていても会員には公開されない（ドリル・動画も見えない）
-- 先に 20261009000000_roadmap_extras.sql を実行してください。何度実行しても問題ありません。

alter table public.roadmap_items add column if not exists hidden boolean not null default false;

create or replace function public.roadmap_is_open(p_publish_on date, p_published_at timestamptz, p_hidden boolean)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not coalesce(p_hidden, false)
     and (p_published_at is not null or p_publish_on <= (now() at time zone 'Asia/Tokyo')::date);
$$;

-- 公開の判定を使っている関数を、取り消しに対応した判定に置き換える
create or replace function public.can_view_drill(p_drill uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_active_subscription() and (
    exists (
      select 1 from public.lesson_drills ld
      join public.lessons l on l.id = ld.lesson_id
      where ld.drill_id = p_drill and l.member_id = auth.uid()
    )
    or exists (
      select 1 from public.roadmap_items r
      where r.drill_id = p_drill and r.member_id = auth.uid()
        and public.roadmap_is_open(r.publish_on, r.published_at, r.hidden)
    )
  );
$$;

create or replace function public.mark_roadmap_seen()
returns void
language sql
security definer
set search_path = ''
as $$
  update public.roadmap_items set seen_at = now()
  where member_id = auth.uid() and seen_at is null
    and public.roadmap_is_open(publish_on, published_at, hidden);
$$;

create or replace function public.can_log_roadmap(p_item uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_active_subscription() and exists (
    select 1 from public.roadmap_items r
    where r.id = p_item and r.member_id = auth.uid()
      and public.roadmap_is_open(r.publish_on, r.published_at, r.hidden)
  );
$$;

-- ==========================================================================
-- 20261011000000_rounds.sql
-- ==========================================================================
-- ラウンドのスコア記録
--   会員がラウンドしたスコアを入力し、ベストスコア・平均スコアはそこから自動で計算する
-- 何度実行しても問題ありません。

create table if not exists public.rounds (
  id          uuid primary key default gen_random_uuid(),
  member_id   uuid not null references public.profiles (id) on delete cascade,
  played_on   date not null,
  course_name text not null check (char_length(course_name) between 1 and 100),
  holes       smallint not null default 18 check (holes in (9, 18)),
  score       smallint not null check (score between 20 and 250),
  putts       smallint check (putts between 0 and 150),
  note        text not null default '' check (char_length(note) <= 300),
  created_at  timestamptz not null default now()
);
create index if not exists rounds_member_idx on public.rounds (member_id, played_on desc);

alter table public.rounds enable row level security;

drop policy if exists "rounds: 本人と管理者は閲覧可" on public.rounds;
create policy "rounds: 本人と管理者は閲覧可" on public.rounds
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "rounds: 本人が記録" on public.rounds;
create policy "rounds: 本人が記録" on public.rounds
  for insert to authenticated with check (member_id = auth.uid());
drop policy if exists "rounds: 本人が修正" on public.rounds;
create policy "rounds: 本人が修正" on public.rounds
  for update to authenticated using (member_id = auth.uid()) with check (member_id = auth.uid());
drop policy if exists "rounds: 本人と管理者が削除" on public.rounds;
create policy "rounds: 本人と管理者が削除" on public.rounds
  for delete to authenticated using (member_id = auth.uid() or public.is_admin());

revoke all on public.rounds from anon;

-- ゴルフ場名の候補（会員みんなが入力したゴルフ場名から探す。だれが行ったかは返さない）
create or replace function public.search_courses(p_query text)
returns table (course_name text, rounds bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select r.course_name, count(*) as rounds
  from public.rounds r
  where char_length(coalesce(p_query, '')) >= 1
    and r.course_name ilike '%' || replace(replace(replace(p_query, '\', '\\'), '%', '\%'), '_', '\_') || '%'
  group by r.course_name
  order by count(*) desc, r.course_name
  limit 10;
$$;
revoke execute on function public.search_courses(text) from anon, public;
grant execute on function public.search_courses(text) to authenticated;

-- ==========================================================================
-- 20261012000000_round_halves.sql
-- ==========================================================================
-- スコアを前半・後半（ハーフごと）に入力できるようにする
--   score（合計）は、前半＋後半の合計。後半がない記録は9ホールとして扱う
-- 先に 20261011000000_rounds.sql を実行してください。何度実行しても問題ありません。

alter table public.rounds add column if not exists out_score smallint;   -- 前半（OUT）
alter table public.rounds add column if not exists in_score  smallint;   -- 後半（IN）

alter table public.rounds drop constraint if exists rounds_halves_check;
alter table public.rounds add constraint rounds_halves_check check (
  (out_score is null or out_score between 10 and 125)
  and (in_score is null or in_score between 10 and 125)
  and (out_score is null or score = out_score + coalesce(in_score, 0))
  and (in_score is null or out_score is not null)
);

-- ==========================================================================
-- 20261013000000_admin_ops.sql
-- ==========================================================================
-- 管理者の運営機能
--   ・面談の予定と記録（meetings）：予約・日時変更・結果（完了／欠席／キャンセル）・会員に見せるまとめ
--   ・担当者メモ（staff_notes）：会員には見えない、スタッフ間の申し送り
--   ・会員の「次回の面談」（profiles.next_meeting_at）は、面談の予定から自動で更新する
-- 何度実行しても問題ありません。

create table if not exists public.meetings (
  id           uuid primary key default gen_random_uuid(),
  member_id    uuid not null references public.profiles (id) on delete cascade,
  scheduled_at timestamptz not null,
  duration_min smallint not null default 25 check (duration_min between 5 and 180),
  status       text not null default 'scheduled' check (status in ('scheduled', 'done', 'canceled', 'no_show')),
  summary      text not null default '' check (char_length(summary) <= 2000),   -- 会員にも見える面談のまとめ
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists meetings_time_idx on public.meetings (scheduled_at);
create index if not exists meetings_member_idx on public.meetings (member_id, scheduled_at desc);

create table if not exists public.staff_notes (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid not null references public.profiles (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 2000),
  pinned     boolean not null default false,
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists staff_notes_member_idx on public.staff_notes (member_id, created_at desc);

alter table public.meetings    enable row level security;
alter table public.staff_notes enable row level security;

drop policy if exists "meetings: 本人と管理者は閲覧可" on public.meetings;
create policy "meetings: 本人と管理者は閲覧可" on public.meetings
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "meetings: 管理者は追加・更新・削除可" on public.meetings;
create policy "meetings: 管理者は追加・更新・削除可" on public.meetings
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "staff_notes: 管理者のみ" on public.staff_notes;
create policy "staff_notes: 管理者のみ" on public.staff_notes
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.meetings, public.staff_notes from anon;

-- 面談の予定が変わったら、会員の「次回の面談」を自動で更新する
create or replace function public.sync_next_meeting()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  m uuid := coalesce(new.member_id, old.member_id);
begin
  update public.profiles p set next_meeting_at = (
    select min(x.scheduled_at) from public.meetings x
    where x.member_id = m and x.status = 'scheduled' and x.scheduled_at >= now() - interval '2 hours'
  ) where p.id = m;
  return null;
end;
$$;

create or replace function public.touch_meeting()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists meetings_touch on public.meetings;
create trigger meetings_touch before update on public.meetings
  for each row execute function public.touch_meeting();

drop trigger if exists meetings_sync_next on public.meetings;
create trigger meetings_sync_next after insert or update or delete on public.meetings
  for each row execute function public.sync_next_meeting();

-- これまで会員情報に直接入れていた「次回の面談日時」を、面談の予定として移す
insert into public.meetings (member_id, scheduled_at)
select p.id, p.next_meeting_at from public.profiles p
where p.next_meeting_at is not null
  and not exists (select 1 from public.meetings x where x.member_id = p.id and x.scheduled_at = p.next_meeting_at);

-- ==========================================================================
-- 20261014000000_admin_insights.sql
-- ==========================================================================
-- 管理者の運営機能（その2）
--   ・カウンセリングシート（member_karte）：会員には見えない、初回カウンセリングの記録
--   ・レッスン文のテンプレート（lesson_templates）
--   ・お祝い済みの記録（admin_acks）：ベスト更新などを「お祝い済み」にした記録
--   ・契約の開始／終了の記録（membership_events）：月のまとめ（入会・退会・継続率）に使う
--   ・提出動画に「対応した日時」（submissions.reviewed_at）：返信までの時間の計算に使う
-- 何度実行しても問題ありません。

-- =========================================================
-- カウンセリングシート
-- =========================================================
create table if not exists public.member_karte (
  member_id    uuid primary key references public.profiles (id) on delete cascade,
  golf_history text not null default '' check (char_length(golf_history) <= 500),  -- ゴルフ歴・ラウンド頻度
  practice_env text not null default '' check (char_length(practice_env) <= 500),  -- 練習環境・練習頻度
  body_notes   text not null default '' check (char_length(body_notes) <= 500),    -- ケガ・体の状態
  goals        text not null default '' check (char_length(goals) <= 500),         -- 目標（具体的に・いつまでに）
  issues       text not null default '' check (char_length(issues) <= 500),        -- 悩み・課題
  contact_pref text not null default '' check (char_length(contact_pref) <= 300),  -- 連絡方法・連絡しやすい時間帯
  notes        text not null default '' check (char_length(notes) <= 2000),        -- その他
  updated_at   timestamptz not null default now(),
  updated_by   uuid references public.profiles (id) on delete set null default auth.uid()
);

-- =========================================================
-- レッスン文のテンプレート
-- =========================================================
create table if not exists public.lesson_templates (
  id         uuid primary key default gen_random_uuid(),
  field      text not null default 'feedback' check (field in ('point', 'feedback', 'practice')),
  title      text not null check (char_length(title) between 1 and 50),
  body       text not null check (char_length(body) between 1 and 3000),
  created_at timestamptz not null default now()
);
create index if not exists lesson_templates_field_idx on public.lesson_templates (field, title);

-- =========================================================
-- お祝い済みの記録
-- =========================================================
create table if not exists public.admin_acks (
  kind       text not null check (kind in ('celebration')),
  ref_id     uuid not null,
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  primary key (kind, ref_id)
);

-- =========================================================
-- 契約の開始／終了の記録
-- =========================================================
create table if not exists public.membership_events (
  id         bigint generated always as identity primary key,
  member_id  uuid not null references public.profiles (id) on delete cascade,
  kind       text not null check (kind in ('start', 'stop')),
  created_at timestamptz not null default now()
);
create index if not exists membership_events_time_idx on public.membership_events (created_at);

create or replace function public.log_membership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  was_active boolean := false;
  is_active  boolean;
begin
  if new.role = 'admin' then return null; end if;
  if tg_op = 'UPDATE' then
    was_active := old.subscription_status in ('active', 'trialing') or coalesce(old.access_until >= current_date, false);
  end if;
  is_active := new.subscription_status in ('active', 'trialing') or coalesce(new.access_until >= current_date, false);
  if was_active is distinct from is_active then
    insert into public.membership_events (member_id, kind) values (new.id, case when is_active then 'start' else 'stop' end);
  end if;
  return null;
end;
$$;

drop trigger if exists profiles_log_membership on public.profiles;
create trigger profiles_log_membership after insert or update of subscription_status, access_until on public.profiles
  for each row execute function public.log_membership();

-- 今契約中の会員は、登録日を開始日として記録しておく（初回だけ）
insert into public.membership_events (member_id, kind, created_at)
select p.id, 'start', p.created_at from public.profiles p
where p.role <> 'admin'
  and (p.subscription_status in ('active', 'trialing') or p.access_until >= current_date)
  and not exists (select 1 from public.membership_events e where e.member_id = p.id);

-- =========================================================
-- 提出動画の「対応した日時」
-- =========================================================
alter table public.submissions add column if not exists reviewed_at timestamptz;

create or replace function public.stamp_reviewed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'reviewed' and old.status is distinct from 'reviewed' then
    new.reviewed_at := coalesce(new.reviewed_at, now());
  elsif new.status = 'pending' then
    new.reviewed_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists submissions_stamp_reviewed on public.submissions;
create trigger submissions_stamp_reviewed before update of status on public.submissions
  for each row execute function public.stamp_reviewed();

-- これまでの対応済み動画は、レッスンを作った日時を対応日時にする
update public.submissions s set reviewed_at = (
  select min(l.created_at) from public.lessons l where l.submission_id = s.id
) where s.status = 'reviewed' and s.reviewed_at is null;

-- =========================================================
-- 閲覧・編集の権限（すべて管理者のみ。会員からは見えません）
-- =========================================================
alter table public.member_karte      enable row level security;
alter table public.lesson_templates  enable row level security;
alter table public.admin_acks        enable row level security;
alter table public.membership_events enable row level security;

drop policy if exists "member_karte: 管理者のみ" on public.member_karte;
create policy "member_karte: 管理者のみ" on public.member_karte
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "lesson_templates: 管理者のみ" on public.lesson_templates;
create policy "lesson_templates: 管理者のみ" on public.lesson_templates
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "admin_acks: 管理者のみ" on public.admin_acks;
create policy "admin_acks: 管理者のみ" on public.admin_acks
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "membership_events: 管理者は閲覧可" on public.membership_events;
create policy "membership_events: 管理者は閲覧可" on public.membership_events
  for select to authenticated using (public.is_admin());

revoke all on public.member_karte, public.lesson_templates, public.admin_acks, public.membership_events from anon;

-- ==========================================================================
-- 20261015000000_drill_tags.sql
-- ==========================================================================
-- ドリルの区分（タグ）
--   ・P1〜P10、クラブ、球筋、ミス、ショットなどの区分を複数付けて、ドリル集から探しやすくする
-- 何度実行しても問題ありません。

alter table public.drills add column if not exists tags text[] not null default '{}';
alter table public.drills drop constraint if exists drills_tags_check;
alter table public.drills add constraint drills_tags_check
  check (cardinality(tags) <= 40 and char_length(array_to_string(tags, '')) <= 800);
create index if not exists drills_tags_idx on public.drills using gin (tags);

-- ==========================================================================
-- 20261016000000_submission_cancel.sql
-- ==========================================================================
-- 間違えて送った動画の「取り消し依頼」
--   ・会員は、まだコーチが確認していない（確認待ちの）自分の動画について取り消しを依頼できる
--   ・管理者が削除すると、今月の提出本数が1本分戻る（本数は送った動画の数で数えているため）
-- 何度実行しても問題ありません。

alter table public.submissions add column if not exists cancel_requested_at timestamptz;
alter table public.submissions add column if not exists cancel_reason text not null default '';
alter table public.submissions drop constraint if exists submissions_cancel_reason_check;
alter table public.submissions add constraint submissions_cancel_reason_check check (char_length(cancel_reason) <= 300);

-- 会員：取り消しを依頼する（確認待ちの自分の動画だけ）
create or replace function public.request_submission_cancel(p_id uuid, p_reason text default '')
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.submissions
     set cancel_requested_at = now(), cancel_reason = left(coalesce(p_reason, ''), 300)
   where id = p_id and member_id = auth.uid() and status = 'pending';
  if not found then
    raise exception 'この動画は取り消しを依頼できません（コーチが確認済みの可能性があります）';
  end if;
end;
$$;

-- 会員：依頼をやめる
create or replace function public.withdraw_submission_cancel(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.submissions set cancel_requested_at = null, cancel_reason = ''
   where id = p_id and member_id = auth.uid();
end;
$$;

revoke execute on function public.request_submission_cancel(uuid, text) from anon, public;
revoke execute on function public.withdraw_submission_cancel(uuid) from anon, public;
grant execute on function public.request_submission_cancel(uuid, text) to authenticated;
grant execute on function public.withdraw_submission_cancel(uuid) to authenticated;

create index if not exists submissions_cancel_idx on public.submissions (cancel_requested_at) where cancel_requested_at is not null;

-- ==========================================================================
-- 20261017000000_quota_exempt.sql
-- ==========================================================================
-- 提出本数に「数えない」動画
--   ・こちら側のミスなどで、動画は残したまま今月の提出本数を戻したいときに使う
--   ・quota_exempt = true の動画は、今月の提出本数に数えない
-- 何度実行しても問題ありません。

alter table public.submissions add column if not exists quota_exempt boolean not null default false;

create or replace function public.can_submit_video()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and (p.subscription_status in ('active', 'trialing') or p.access_until >= current_date)
      and (
        p.plan is distinct from 'SUBSCRIPTION'
        or (
          select count(*) from public.submissions s
          where s.member_id = p.id
            and not s.quota_exempt
            and s.created_at >= (date_trunc('month', now() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo')
        ) < 2 + case
              when p.extra_submissions_month = date_trunc('month', now() at time zone 'Asia/Tokyo')::date
              then p.extra_submissions else 0 end
      )
  );
$$;

revoke execute on function public.can_submit_video() from anon, public;
grant execute on function public.can_submit_video() to authenticated, service_role;

-- ==========================================================================
-- 20261018000000_credits.sql
-- ==========================================================================
-- 動画提出・面談の「権利（回数）」
--   ・プランを契約していると、毎月1日に（その月の初めの利用時にも念のため）プランごとの回数を付与する
--   ・月の途中で契約した場合：10日までなら、その月の分も自動で付与。11日以降は、その月は自動で付与しない（スタッフが手動で付与できる）
--   ・初めて契約したときに「初回無料オンライン面談」の権利を1回付与する
--   ・権利は、付与された月から半年後の月末まで有効（例：10月に付与 → 翌年4月30日まで）。過ぎると使えなくなる
--   ・使うときは、期限が近いものから使う
--   ・動画：送ったときに使う。削除・「回数に数えない」で戻る
--   ・面談：「権利を使う」で予約したときに使う。キャンセルで戻る（欠席は戻らない）
-- 何度実行しても問題ありません。

-- =========================================================
-- プラン（仮：梅・竹・松）と、毎月の回数
-- =========================================================
alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles add constraint profiles_plan_check
  check (plan in ('SUBSCRIPTION', 'YOUCAN', 'UME', 'TAKE', 'MATSU'));

create table if not exists public.plan_quotas (
  plan    text primary key,
  video   smallint not null default 0 check (video between 0 and 20),
  meeting smallint not null default 0 check (meeting between 0 and 10)
);
insert into public.plan_quotas (plan, video, meeting) values
  ('UME', 1, 0), ('TAKE', 2, 0), ('MATSU', 2, 1),
  ('SUBSCRIPTION', 2, 1)   -- これまでのサブスクリプション制（松と同じ内容）
on conflict (plan) do nothing;

alter table public.plan_quotas enable row level security;
drop policy if exists "plan_quotas: だれでも閲覧可" on public.plan_quotas;
create policy "plan_quotas: だれでも閲覧可" on public.plan_quotas for select to authenticated using (true);
drop policy if exists "plan_quotas: 管理者が変更" on public.plan_quotas;
create policy "plan_quotas: 管理者が変更" on public.plan_quotas
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- =========================================================
-- 権利（1回分＝1行）
-- =========================================================
create table if not exists public.credits (
  id            uuid primary key default gen_random_uuid(),
  member_id     uuid not null references public.profiles (id) on delete cascade,
  kind          text not null check (kind in ('video', 'meeting')),
  source        text not null check (source in ('monthly', 'first_free', 'purchase', 'manual')),
  period        date,                              -- 毎月の付与：どの月の分か（その月の1日）
  granted_on    date not null,
  expires_on    date not null,
  note          text not null default '' check (char_length(note) <= 200),
  used_at       timestamptz,
  used_ref_type text check (used_ref_type in ('submission', 'meeting')),
  used_ref_id   uuid,
  created_by    uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at    timestamptz not null default now()
);
create index if not exists credits_member_idx on public.credits (member_id, kind, expires_on) where used_at is null;
create index if not exists credits_ref_idx on public.credits (used_ref_type, used_ref_id);
create index if not exists credits_period_idx on public.credits (member_id, source, period);

alter table public.credits enable row level security;
drop policy if exists "credits: 本人と管理者は閲覧可" on public.credits;
create policy "credits: 本人と管理者は閲覧可" on public.credits
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "credits: 管理者が削除" on public.credits;
create policy "credits: 管理者が削除" on public.credits
  for delete to authenticated using (public.is_admin() and used_at is null);
revoke all on public.credits, public.plan_quotas from anon;

-- 面談の支払い方法：credit＝権利を使う／paid＝都度払い（支払い済み）／unpaid＝都度払い（未払い）／free＝無料（サービス）／none＝記録なし（これまでの面談）
alter table public.meetings add column if not exists pay_type text not null default 'none';
alter table public.meetings drop constraint if exists meetings_pay_type_check;
alter table public.meetings add constraint meetings_pay_type_check check (pay_type in ('credit', 'paid', 'unpaid', 'free', 'none'));
alter table public.meetings alter column pay_type set default 'credit';

-- =========================================================
-- 共通の計算
-- =========================================================
create or replace function public.jst_today()
returns date language sql stable set search_path = '' as $$
  select (now() at time zone 'Asia/Tokyo')::date;
$$;

-- 付与された月から半年後の月末
create or replace function public.credit_expiry(p_granted date)
returns date language sql immutable set search_path = '' as $$
  select (date_trunc('month', p_granted) + interval '7 months' - interval '1 day')::date;
$$;

create or replace function public.is_member_active(p_member uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_member and p.role <> 'admin'
      and (p.subscription_status in ('active', 'trialing') or p.access_until >= public.jst_today())
  );
$$;

-- 使える権利の数
create or replace function public.available_credits(p_member uuid, p_kind text)
returns integer language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.credits
  where member_id = p_member and kind = p_kind and used_at is null and expires_on >= public.jst_today();
$$;

-- 権利をまとめて付与する（内部用）
create or replace function public.add_credits(p_member uuid, p_kind text, p_count int, p_source text, p_note text, p_period date)
returns void language plpgsql security definer set search_path = '' as $$
declare
  d date := public.jst_today();
begin
  if p_count is null or p_count <= 0 then return; end if;
  insert into public.credits (member_id, kind, source, period, granted_on, expires_on, note, created_by)
  select p_member, p_kind, p_source, p_period, d, public.credit_expiry(d), coalesce(p_note, ''), auth.uid()
  from generate_series(1, p_count);
end;
$$;

-- 1人分の「今月の権利」を付与する（まだ付与していなければ）
--   p_force = true のときは、11日以降に契約した月でも付与する（スタッフの手動付与）
create or replace function public.grant_monthly_for(p_member uuid, p_force boolean default false)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  m date := date_trunc('month', public.jst_today())::date;
  q record;
  late_start boolean;
  added int := 0;
begin
  if not public.is_member_active(p_member) then return 0; end if;
  select pq.video, pq.meeting into q
    from public.profiles p join public.plan_quotas pq on pq.plan = p.plan
   where p.id = p_member;
  if not found then return 0; end if;   -- 回数の決まりがないプラン（ユーキャン制など）

  -- 初回無料オンライン面談（はじめて契約したときに1回だけ）
  if not exists (select 1 from public.credits where member_id = p_member and source = 'first_free') then
    perform public.add_credits(p_member, 'meeting', 1, 'first_free', '初回無料オンライン面談', null);
    added := added + 1;
  end if;

  if exists (select 1 from public.credits where member_id = p_member and source = 'monthly' and period = m) then
    return added;
  end if;

  -- 今月の11日以降に契約を始めた場合、今月の分は自動では付与しない
  select exists (
    select 1 from public.membership_events e
    where e.member_id = p_member and e.kind = 'start'
      and (e.created_at at time zone 'Asia/Tokyo')::date >= m
      and extract(day from (e.created_at at time zone 'Asia/Tokyo')) >= 11
  ) into late_start;
  if late_start and not p_force then return added; end if;

  perform public.add_credits(p_member, 'video', q.video, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  perform public.add_credits(p_member, 'meeting', q.meeting, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  -- 動画も面談も0回のプランでも「付与済み」と分かるように、0回のときは何も入れない（次回も確認するだけ）
  return added + q.video + q.meeting;
end;
$$;

-- 契約中の全員に今月の権利を付与する（毎日の自動処理・管理画面から呼ぶ）
create or replace function public.grant_monthly_credits()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  total int := 0;
begin
  -- 管理者・サーバー・毎日の自動処理（pg_cron はデータベースに直接つないで動く）だけが実行できる
  if not (public.is_admin() or public.is_service_role() or session_user in ('postgres', 'supabase_admin')) then
    raise exception '権限がありません';
  end if;
  for r in select p.id from public.profiles p join public.plan_quotas pq on pq.plan = p.plan loop
    total := total + public.grant_monthly_for(r.id, false);
  end loop;
  return total;
end;
$$;

-- 会員が自分の今月の権利を受け取る（ページを開いたときに念のため呼ぶ）
create or replace function public.ensure_my_credits()
returns integer language sql security definer set search_path = '' as $$
  select public.grant_monthly_for(auth.uid(), false);
$$;

-- 管理者：今月分を手動で付与（11日以降に契約した人など）
create or replace function public.admin_grant_month(p_member uuid)
returns integer language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception '権限がありません'; end if;
  if exists (select 1 from public.credits where member_id = p_member and source = 'monthly' and period = date_trunc('month', public.jst_today())::date) then
    raise exception '今月の分はすでに付与されています';
  end if;
  return public.grant_monthly_for(p_member, true);
end;
$$;

-- 管理者：権利を追加（都度購入・お詫びなど）
create or replace function public.admin_add_credits(p_member uuid, p_kind text, p_count int, p_note text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception '権限がありません'; end if;
  if p_count < 1 or p_count > 20 then raise exception '回数は1〜20で指定してください'; end if;
  perform public.add_credits(p_member, p_kind, p_count, 'purchase', p_note, null);
end;
$$;

-- 権利を1回使う（期限が近いものから）
create or replace function public.use_credit(p_member uuid, p_kind text, p_ref_type text, p_ref_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  cid uuid;
begin
  select id into cid from public.credits
   where member_id = p_member and kind = p_kind and used_at is null and expires_on >= public.jst_today()
   order by expires_on, granted_on, created_at
   limit 1 for update skip locked;
  if cid is null then
    raise exception using message = case p_kind when 'video' then '動画を送る権利が残っていません' else '面談の権利が残っていません。都度払いを選んでください' end;
  end if;
  update public.credits set used_at = now(), used_ref_type = p_ref_type, used_ref_id = p_ref_id where id = cid;
  return cid;
end;
$$;

-- 使った権利を戻す
create or replace function public.release_credit(p_ref_type text, p_ref_id uuid)
returns void language sql security definer set search_path = '' as $$
  update public.credits set used_at = null, used_ref_type = null, used_ref_id = null
   where used_ref_type = p_ref_type and used_ref_id = p_ref_id;
$$;

-- 回数の決まりがあるプランかどうか
create or replace function public.has_quota_plan(p_member uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p join public.plan_quotas pq on pq.plan = p.plan where p.id = p_member);
$$;

-- =========================================================
-- 動画を送れるかどうか（今月の権利をまだ受け取っていなければ、先に受け取る）
-- =========================================================
create or replace function public.can_submit_video()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if not public.is_member_active(auth.uid()) then return false; end if;
  if not public.has_quota_plan(auth.uid()) then return true; end if;   -- ユーキャン制など
  perform public.grant_monthly_for(auth.uid(), false);
  return public.available_credits(auth.uid(), 'video') > 0;
end;
$$;

-- =========================================================
-- 自動で権利を使う・戻す
-- =========================================================
create or replace function public.credits_on_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if public.has_quota_plan(new.member_id) and not new.quota_exempt then
      perform public.use_credit(new.member_id, 'video', 'submission', new.id);
    end if;
    return null;
  elsif tg_op = 'DELETE' then
    perform public.release_credit('submission', old.id);
    return null;
  else
    if new.quota_exempt and not old.quota_exempt then
      perform public.release_credit('submission', new.id);
    elsif old.quota_exempt and not new.quota_exempt and public.has_quota_plan(new.member_id) then
      perform public.use_credit(new.member_id, 'video', 'submission', new.id);
    end if;
    return null;
  end if;
end;
$$;

drop trigger if exists submissions_credits on public.submissions;
create trigger submissions_credits after insert or delete or update of quota_exempt on public.submissions
  for each row execute function public.credits_on_submission();

create or replace function public.credits_on_meeting()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  had boolean := false;
  hold boolean := false;
begin
  if tg_op in ('UPDATE', 'DELETE') then had := old.pay_type = 'credit' and old.status <> 'canceled'; end if;
  if tg_op in ('INSERT', 'UPDATE') then hold := new.pay_type = 'credit' and new.status <> 'canceled'; end if;
  if had and not hold then perform public.release_credit('meeting', old.id); end if;
  if hold and not had then perform public.use_credit(new.member_id, 'meeting', 'meeting', new.id); end if;
  return null;
end;
$$;

drop trigger if exists meetings_credits on public.meetings;
create trigger meetings_credits after insert or delete or update of status, pay_type on public.meetings
  for each row execute function public.credits_on_meeting();

-- 内部用の関数は、会員が直接呼べないようにする
revoke execute on function public.add_credits(uuid, text, int, text, text, date) from public, anon, authenticated;
revoke execute on function public.use_credit(uuid, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.release_credit(text, uuid) from public, anon, authenticated;
revoke execute on function public.grant_monthly_for(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.grant_monthly_credits() from public, anon;
grant execute on function public.grant_monthly_credits() to authenticated, service_role;
revoke execute on function public.ensure_my_credits() from public, anon;
grant execute on function public.ensure_my_credits() to authenticated;
revoke execute on function public.admin_grant_month(uuid) from public, anon;
grant execute on function public.admin_grant_month(uuid) to authenticated;
revoke execute on function public.admin_add_credits(uuid, text, int, text) from public, anon;
grant execute on function public.admin_add_credits(uuid, text, int, text) to authenticated;
revoke execute on function public.can_submit_video() from public, anon;
grant execute on function public.can_submit_video() to authenticated, service_role;

-- =========================================================
-- これまでの会員の引き継ぎ（初回だけ）
--   ・契約中の会員に今月の分を付与し、今月すでに送った動画の分を使ったことにする
--   ・「今月の追加本数」は、追加の権利（都度購入）として付与する
--   ・すでに契約中の会員には「初回無料オンライン面談」は付与しない（新しく契約する人から）
-- =========================================================
do $$
declare
  r record;
  s record;
  m date := date_trunc('month', public.jst_today())::date;
begin
  if exists (select 1 from public.credits) then return; end if;
  for r in select p.id, p.extra_submissions, p.extra_submissions_month from public.profiles p
           join public.plan_quotas pq on pq.plan = p.plan
           where public.is_member_active(p.id) loop
    insert into public.credits (member_id, kind, source, period, granted_on, expires_on, note, created_by)
      values (r.id, 'meeting', 'first_free', null, public.jst_today(), public.jst_today() - 1, '（既存会員のため対象外）', null);
    perform public.grant_monthly_for(r.id, true);
    if r.extra_submissions_month = m and r.extra_submissions > 0 then
      perform public.add_credits(r.id, 'video', r.extra_submissions, 'purchase', '今月の追加本数から引き継ぎ', null);
    end if;
    for s in select id from public.submissions
             where member_id = r.id and not quota_exempt
               and created_at >= (m::timestamp at time zone 'Asia/Tokyo') order by created_at loop
      begin
        perform public.use_credit(r.id, 'video', 'submission', s.id);
      exception when others then null;
      end;
    end loop;
  end loop;
end $$;

-- 引き継ぎ用に作った「対象外」の行は使えない（期限切れ）ので残しておく（初回無料を二重に付与しないため）

-- =========================================================
-- 毎日 0:05（日本時間）に、今月の権利をまとめて付与する
--   Supabase の「Database → Extensions」で pg_cron を有効にしてから、このファイルをもう一度実行してください。
--   有効でない場合も、会員がページを開いたとき・動画を送るとき・管理画面を開いたときに付与されます。
-- =========================================================
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      perform cron.unschedule('grant-monthly-credits');
    exception when others then null;
    end;
    perform cron.schedule('grant-monthly-credits', '5 15 * * *', 'select public.grant_monthly_credits()');
  else
    raise notice 'pg_cron が有効ではないため、自動の付与は設定していません（ページを開いたときに付与されます）';
  end if;
end $$;

-- ==========================================================================
-- 20261019000000_account_deletion.sql
-- ==========================================================================
-- アカウント削除と、解約・退会のお知らせ
--   ・会員がアプリから「アカウントを削除」できる（契約中の場合は、先に解約が必要）
--   ・削除の申し込みから30日間は、ログインして元に戻せる。30日を過ぎると、動画・記録をすべて削除する
--     （実際の削除は、毎日動く purge-old-videos がまとめて行う）
--   ・Web（Stripe）での解約・解約の取り消し・アカウント削除・再登録があったら、管理画面に「お知らせ」を出す
--   ・削除した会員のメールアドレスは、読めない形（ハッシュ）だけ残し、再登録のときに「以前の会員」と分かるようにする
-- 何度実行しても問題ありません。

alter table public.profiles add column if not exists deletion_requested_at timestamptz;  -- 削除の申し込み日時（30日後に削除）
alter table public.profiles add column if not exists cancel_at timestamptz;              -- Web で解約した場合の、利用が終わる日時

-- 上の2つは会員が直接変更できない（専用の手続き・Stripe からのみ）
create or replace function public.guard_profile_account()
returns trigger language plpgsql set search_path = '' as $$
begin
  if public.is_service_role() then return new; end if;
  if new.deletion_requested_at is distinct from old.deletion_requested_at
  or new.cancel_at is distinct from old.cancel_at then
    raise exception '変更できない項目が含まれています';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_profile_account on public.profiles;
create trigger guard_profile_account before update on public.profiles
  for each row execute function public.guard_profile_account();

-- =========================================================
-- 管理画面のお知らせ（解約・退会・再登録）
-- =========================================================
create table if not exists public.member_notices (
  id          bigint generated always as identity primary key,
  member_id   uuid references public.profiles (id) on delete set null,  -- 削除後も、お知らせは残す
  member_name text not null default '',
  kind        text not null check (kind in ('cancel_scheduled', 'cancel_withdrawn', 'canceled', 'delete_requested', 'delete_restored', 'deleted', 'rejoined')),
  detail      text not null default '' check (char_length(detail) <= 500),
  created_at  timestamptz not null default now(),
  acked_at    timestamptz,
  acked_by    uuid references public.profiles (id) on delete set null
);
create index if not exists member_notices_open_idx on public.member_notices (created_at) where acked_at is null;

alter table public.member_notices enable row level security;
drop policy if exists "member_notices: 管理者は閲覧可" on public.member_notices;
create policy "member_notices: 管理者は閲覧可" on public.member_notices
  for select to authenticated using (public.is_admin());
drop policy if exists "member_notices: 管理者が確認済みにする" on public.member_notices;
create policy "member_notices: 管理者が確認済みにする" on public.member_notices
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.member_notices from anon;

create or replace function public.add_member_notice(p_member uuid, p_kind text, p_detail text)
returns void language sql security definer set search_path = '' as $$
  insert into public.member_notices (member_id, member_name, kind, detail)
  select p_member, coalesce((select coalesce(nullif(name, ''), email, '') from public.profiles where id = p_member), ''), p_kind, coalesce(p_detail, '');
$$;
revoke execute on function public.add_member_notice(uuid, text, text) from public, anon, authenticated;
grant execute on function public.add_member_notice(uuid, text, text) to service_role;

-- =========================================================
-- 以前の会員（削除した会員のメールアドレスのハッシュだけを残す）
-- =========================================================
create table if not exists public.former_members (
  email_hash text primary key,
  deleted_at timestamptz not null default now()
);
alter table public.former_members enable row level security;   -- 方針なし＝会員・管理者からは見えない
revoke all on public.former_members from anon, authenticated;

create or replace function public.email_hash(p_email text)
returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(lower(trim(coalesce(p_email, ''))), 'UTF8')), 'hex');
$$;

-- 削除の前に呼ぶ（サーバーのみ）
create or replace function public.remember_former_member(p_member uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  em text;
begin
  select email into em from public.profiles where id = p_member;
  if em is null or em = '' then return; end if;
  insert into public.former_members (email_hash, deleted_at) values (public.email_hash(em), now())
  on conflict (email_hash) do update set deleted_at = excluded.deleted_at;
  perform public.add_member_notice(p_member, 'deleted', '30日が過ぎたため、動画・記録をすべて削除しました');
end;
$$;
revoke execute on function public.remember_former_member(uuid) from public, anon, authenticated;
grant execute on function public.remember_former_member(uuid) to service_role;

-- 新しく登録した人が以前の会員なら、お知らせを出す（初回無料面談は通常どおり付与される）
create or replace function public.notice_rejoined()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  prev timestamptz;
begin
  select deleted_at into prev from public.former_members where email_hash = public.email_hash(new.email);
  if prev is not null then
    perform public.add_member_notice(new.id, 'rejoined',
      '以前の会員が再登録しました（前回の削除：' || to_char(prev at time zone 'Asia/Tokyo', 'YYYY/MM/DD') || '）。初回面談でスイングの変化を確認してください');
  end if;
  return null;
end;
$$;
drop trigger if exists profiles_notice_rejoined on public.profiles;
create trigger profiles_notice_rejoined after insert on public.profiles
  for each row execute function public.notice_rejoined();

-- =========================================================
-- アカウント削除の申し込み・取り消し（会員本人）
-- =========================================================
create or replace function public.request_account_deletion()
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  p record;
begin
  select * into p from public.profiles where id = auth.uid();
  if not found then raise exception 'ログインが必要です'; end if;
  if p.role = 'admin' then raise exception '管理者のアカウントは削除できません'; end if;
  if p.deletion_requested_at is not null then return p.deletion_requested_at + interval '30 days'; end if;
  -- 月額の支払いが続いている間は削除できない（先に解約）
  if p.subscription_status in ('active', 'trialing', 'past_due', 'unpaid', 'paused') and p.cancel_at is null then
    raise exception '先にお支払いの解約が必要です。「契約・お支払い」から解約してください';
  end if;
  update public.profiles set deletion_requested_at = now() where id = p.id;
  perform public.add_member_notice(p.id, 'delete_requested',
    'アカウントの削除を申し込みました（' || to_char((now() + interval '30 days') at time zone 'Asia/Tokyo', 'YYYY/MM/DD') || ' に完全に削除）');
  return now() + interval '30 days';
end;
$$;

create or replace function public.cancel_account_deletion()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and deletion_requested_at is not null) then return; end if;
  update public.profiles set deletion_requested_at = null where id = auth.uid();
  perform public.add_member_notice(auth.uid(), 'delete_restored', 'アカウントの削除を取り消し、元に戻しました');
end;
$$;

revoke execute on function public.request_account_deletion() from public, anon;
grant execute on function public.request_account_deletion() to authenticated;
revoke execute on function public.cancel_account_deletion() from public, anon;
grant execute on function public.cancel_account_deletion() to authenticated;

-- 削除の手続き中の会員は、動画を送れない
create or replace function public.can_submit_video()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if not public.is_member_active(auth.uid()) then return false; end if;
  if exists (select 1 from public.profiles where id = auth.uid() and deletion_requested_at is not null) then return false; end if;
  if not public.has_quota_plan(auth.uid()) then return true; end if;   -- ユーキャン制など
  perform public.grant_monthly_for(auth.uid(), false);
  return public.available_credits(auth.uid(), 'video') > 0;
end;
$$;

-- ==========================================================================
-- 20261020000000_celebrations.sql
-- ==========================================================================
-- お祝いメッセージ（コーチ → 会員）
--   ・管理画面の「お祝い」から、メッセージを付けて会員に送る（ベスト更新・好スコア・入会記念など）
--   ・会員はアプリのホームで受け取り、「お祝い」ページでこれまでのお祝いを見返せる
-- 何度実行しても問題ありません。

create table if not exists public.celebrations (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid not null references public.profiles (id) on delete cascade,
  round_id   uuid references public.rounds (id) on delete set null,   -- スコアのお祝いのとき
  stamp      text not null default 'trophy' check (stamp in ('trophy', 'party', 'flag', 'clap', 'fire', 'star')),
  title      text not null check (char_length(title) between 1 and 60),
  message    text not null default '' check (char_length(message) <= 1000),
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  seen_at    timestamptz
);
create index if not exists celebrations_member_idx on public.celebrations (member_id, created_at desc);

alter table public.celebrations enable row level security;
drop policy if exists "celebrations: 本人と管理者は閲覧可" on public.celebrations;
create policy "celebrations: 本人と管理者は閲覧可" on public.celebrations
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "celebrations: 管理者が送る" on public.celebrations;
create policy "celebrations: 管理者が送る" on public.celebrations
  for insert to authenticated with check (public.is_admin());
drop policy if exists "celebrations: 管理者が編集" on public.celebrations;
create policy "celebrations: 管理者が編集" on public.celebrations
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "celebrations: 管理者が削除" on public.celebrations;
create policy "celebrations: 管理者が削除" on public.celebrations
  for delete to authenticated using (public.is_admin());
revoke all on public.celebrations from anon;

-- 会員：受け取ったお祝いを「見た」にする
create or replace function public.mark_celebrations_seen()
returns void language sql security definer set search_path = '' as $$
  update public.celebrations set seen_at = now() where member_id = auth.uid() and seen_at is null;
$$;
revoke execute on function public.mark_celebrations_seen() from public, anon;
grant execute on function public.mark_celebrations_seen() to authenticated;

-- ==========================================================================
-- 20261021000000_word_checks.sql
-- ==========================================================================
-- 今日のゴルフ用語の「わかった！」を記録する（連続日数とバッジに使う）
--   ・これまではスマホの中だけに記録していたので、端末を変えると連続日数が消えていた
--   ・今日と昨日の分だけ記録できる（日本時間）
-- 何度実行しても問題ありません。

create table if not exists public.word_checks (
  member_id  uuid not null references public.profiles (id) on delete cascade default auth.uid(),
  checked_on date not null,
  created_at timestamptz not null default now(),
  primary key (member_id, checked_on)
);

alter table public.word_checks enable row level security;
drop policy if exists "word_checks: 本人と管理者は閲覧可" on public.word_checks;
create policy "word_checks: 本人と管理者は閲覧可" on public.word_checks
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "word_checks: 本人が記録" on public.word_checks;
create policy "word_checks: 本人が記録" on public.word_checks
  for insert to authenticated
  with check (
    member_id = auth.uid()
    and checked_on <= (now() at time zone 'Asia/Tokyo')::date
    and checked_on >= (now() at time zone 'Asia/Tokyo')::date - 1
  );
revoke all on public.word_checks from anon;

-- ==========================================================================
-- 20261026000000_stats.sql
-- ==========================================================================
-- 統計（スタッフの「統計」ページ）に使う記録
--   ・member_survey：はじめのアンケート（どこで知ったか・年代・ゴルフ歴・スコア・地域・店舗の利用）
--   ・lesson_ratings：レッスンごとの評価（役に立った／まあまあ／わかりにくい）
--   ・nps_responses：月1回の「友だちにすすめたい度」（0〜10点）
--   ・exit_reasons：退会の理由（会員が答える／スタッフが聞き取って記録）。アカウント削除後も理由だけ残す
--   ・profiles.last_seen_at：最後にアプリを開いた日時（辞めそうな人を早めに見つけるため）
-- 何度実行しても問題ありません。

-- =========================================================
-- はじめのアンケート（1人1行。あとから変更できる）
-- =========================================================
create table if not exists public.member_survey (
  member_id     uuid primary key references public.profiles (id) on delete cascade default auth.uid(),
  referral      text not null default '' check (referral in ('', 'store', 'instagram', 'line', 'youtube', 'search', 'friend', 'flyer', 'other')),
  referral_note text not null default '' check (char_length(referral_note) <= 100),
  age_band      text not null default '' check (age_band in ('', '10s', '20s', '30s', '40s', '50s', '60s', '70s')),
  golf_years    text not null default '' check (golf_years in ('', 'none', 'lt1', '1-3', '3-10', '10+')),
  score_band    text not null default '' check (score_band in ('', 'none', '120+', '110', '100', '90', '80', 'lt80')),
  prefecture    text not null default '' check (char_length(prefecture) <= 10),
  store_use     text not null default '' check (store_use in ('', 'now', 'past', 'never')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
alter table public.member_survey enable row level security;
drop policy if exists "member_survey: 本人と管理者は閲覧可" on public.member_survey;
create policy "member_survey: 本人と管理者は閲覧可" on public.member_survey
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "member_survey: 本人が記録" on public.member_survey;
create policy "member_survey: 本人が記録" on public.member_survey
  for insert to authenticated with check (member_id = auth.uid());
drop policy if exists "member_survey: 本人が変更" on public.member_survey;
create policy "member_survey: 本人が変更" on public.member_survey
  for update to authenticated using (member_id = auth.uid()) with check (member_id = auth.uid());

-- =========================================================
-- レッスンの評価（1レッスン1つ。会員本人だけが付けられる）
-- =========================================================
create table if not exists public.lesson_ratings (
  lesson_id  uuid primary key references public.lessons (id) on delete cascade,
  member_id  uuid not null references public.profiles (id) on delete cascade default auth.uid(),
  rating     smallint not null check (rating between 1 and 3),   -- 3＝役に立った／2＝まあまあ／1＝わかりにくい
  comment    text not null default '' check (char_length(comment) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists lesson_ratings_time_idx on public.lesson_ratings (created_at);
alter table public.lesson_ratings enable row level security;
drop policy if exists "lesson_ratings: 本人と管理者は閲覧可" on public.lesson_ratings;
create policy "lesson_ratings: 本人と管理者は閲覧可" on public.lesson_ratings
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "lesson_ratings: 本人が記録" on public.lesson_ratings;
create policy "lesson_ratings: 本人が記録" on public.lesson_ratings
  for insert to authenticated with check (
    member_id = auth.uid()
    and exists (select 1 from public.lessons l where l.id = lesson_id and l.member_id = auth.uid())
  );
drop policy if exists "lesson_ratings: 本人が変更" on public.lesson_ratings;
create policy "lesson_ratings: 本人が変更" on public.lesson_ratings
  for update to authenticated using (member_id = auth.uid()) with check (member_id = auth.uid());

-- =========================================================
-- 友だちにすすめたい度（月に1回）
-- =========================================================
create table if not exists public.nps_responses (
  member_id  uuid not null references public.profiles (id) on delete cascade default auth.uid(),
  month      date not null,   -- その月の1日
  score      smallint not null check (score between 0 and 10),
  comment    text not null default '' check (char_length(comment) <= 500),
  created_at timestamptz not null default now(),
  primary key (member_id, month)
);
alter table public.nps_responses enable row level security;
drop policy if exists "nps_responses: 本人と管理者は閲覧可" on public.nps_responses;
create policy "nps_responses: 本人と管理者は閲覧可" on public.nps_responses
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "nps_responses: 本人が今月分を記録" on public.nps_responses;
create policy "nps_responses: 本人が今月分を記録" on public.nps_responses
  for insert to authenticated with check (
    member_id = auth.uid() and month = date_trunc('month', (now() at time zone 'Asia/Tokyo'))::date
  );

-- =========================================================
-- 退会の理由（アカウントを削除しても、理由だけは統計用に残す）
-- =========================================================
create table if not exists public.exit_reasons (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid references public.profiles (id) on delete set null default auth.uid(),
  reasons    text[] not null default '{}' check (reasons <@ array['price', 'time', 'effect', 'online', 'coach', 'app', 'store', 'injury', 'quit_golf', 'other']::text[]),
  comment    text not null default '' check (char_length(comment) <= 1000),
  source     text not null default 'member' check (source in ('member', 'staff')),
  created_by uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists exit_reasons_time_idx on public.exit_reasons (created_at);
alter table public.exit_reasons enable row level security;
drop policy if exists "exit_reasons: 本人と管理者は閲覧可" on public.exit_reasons;
create policy "exit_reasons: 本人と管理者は閲覧可" on public.exit_reasons
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "exit_reasons: 本人か管理者が記録" on public.exit_reasons;
create policy "exit_reasons: 本人か管理者が記録" on public.exit_reasons
  for insert to authenticated with check (
    public.is_admin() or (member_id = auth.uid() and source = 'member')
  );
drop policy if exists "exit_reasons: 管理者が削除" on public.exit_reasons;
create policy "exit_reasons: 管理者が削除" on public.exit_reasons
  for delete to authenticated using (public.is_admin());

revoke all on public.member_survey, public.lesson_ratings, public.nps_responses, public.exit_reasons from anon;

-- =========================================================
-- 最後にアプリを開いた日時（1日1回だけ更新）
-- =========================================================
alter table public.profiles add column if not exists last_seen_at timestamptz;

create or replace function public.touch_last_seen()
returns void language sql security definer set search_path = '' as $$
  update public.profiles set last_seen_at = now()
   where id = auth.uid()
     and (last_seen_at is null or last_seen_at < now() - interval '6 hours');
$$;
revoke all on function public.touch_last_seen() from public, anon;
grant execute on function public.touch_last_seen() to authenticated;

-- ==========================================================================
-- 20261027000000_stats_more.sql
-- ==========================================================================
-- 統計を増やすための記録（その2）
--   ・lessons.diag_tags：レッスンの診断の分類（スライス・ダフリなど）
--   ・submissions：撮影方法（SwingFrame／カメラロール）、撮り直した回数、編集したか、アップロードにかかった時間・容量
--   ・signup_sources：どこから来て登録したか（ホームページのリンクの ?from= を自動で記録）
--   ・site_events：ホームページの表示回数と「LINEで相談」「電話する」などのボタンが押された回数（ログイン不要で記録）
--   ・ad_spend：広告にかけた金額（スタッフが月ごとに入力）
--   ・app_events：アプリの画面が開かれた回数、用語集で見つからなかった言葉、アップロードの失敗、アプリのエラー
-- 何度実行しても問題ありません。

-- =========================================================
-- レッスンの診断の分類
-- =========================================================
alter table public.lessons add column if not exists diag_tags text[] not null default '{}';
alter table public.lessons drop constraint if exists lessons_diag_tags_check;
alter table public.lessons add constraint lessons_diag_tags_check check (cardinality(diag_tags) <= 10);

-- =========================================================
-- 提出動画の撮り方・送り方
-- =========================================================
alter table public.submissions add column if not exists capture_source text not null default '' check (capture_source in ('', 'swingframe', 'library'));
alter table public.submissions add column if not exists takes smallint check (takes between 0 and 999);
alter table public.submissions add column if not exists edited boolean;
alter table public.submissions add column if not exists upload_ms integer check (upload_ms >= 0);
alter table public.submissions add column if not exists file_mb numeric(7, 1) check (file_mb >= 0);

-- =========================================================
-- どこから来て登録したか（1人1行。最初の1回だけ）
-- =========================================================
create table if not exists public.signup_sources (
  member_id  uuid primary key references public.profiles (id) on delete cascade default auth.uid(),
  source     text not null default '' check (char_length(source) <= 40),
  first_seen timestamptz,
  created_at timestamptz not null default now()
);
alter table public.signup_sources enable row level security;
drop policy if exists "signup_sources: 本人と管理者は閲覧可" on public.signup_sources;
create policy "signup_sources: 本人と管理者は閲覧可" on public.signup_sources
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "signup_sources: 本人が記録" on public.signup_sources;
create policy "signup_sources: 本人が記録" on public.signup_sources
  for insert to authenticated with check (member_id = auth.uid());

-- =========================================================
-- ホームページの表示・ボタン（だれでも記録できる。個人を特定する情報は持たない）
-- =========================================================
create table if not exists public.site_events (
  id         bigint generated always as identity primary key,
  kind       text not null check (kind in ('view', 'line', 'tel', 'login', 'plan', 'shoot')),
  source     text not null default '' check (char_length(source) <= 40),
  created_at timestamptz not null default now()
);
create index if not exists site_events_time_idx on public.site_events (created_at);
alter table public.site_events enable row level security;
drop policy if exists "site_events: だれでも記録" on public.site_events;
create policy "site_events: だれでも記録" on public.site_events
  for insert to anon, authenticated with check (true);
drop policy if exists "site_events: 管理者が閲覧" on public.site_events;
create policy "site_events: 管理者が閲覧" on public.site_events
  for select to authenticated using (public.is_admin());
grant insert on public.site_events to anon;

-- =========================================================
-- 広告費（スタッフが入力）
-- =========================================================
create table if not exists public.ad_spend (
  month      date not null,
  channel    text not null check (char_length(channel) between 1 and 40),
  amount     integer not null check (amount >= 0),
  updated_at timestamptz not null default now(),
  primary key (month, channel)
);
alter table public.ad_spend enable row level security;
drop policy if exists "ad_spend: 管理者のみ" on public.ad_spend;
create policy "ad_spend: 管理者のみ" on public.ad_spend
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- =========================================================
-- アプリの利用の記録
-- =========================================================
create table if not exists public.app_events (
  id         bigint generated always as identity primary key,
  member_id  uuid references public.profiles (id) on delete cascade default auth.uid(),
  kind       text not null check (kind in ('view', 'glossary_miss', 'upload_fail', 'error')),
  name       text not null default '' check (char_length(name) <= 200),
  created_at timestamptz not null default now()
);
create index if not exists app_events_time_idx on public.app_events (kind, created_at);
alter table public.app_events enable row level security;
drop policy if exists "app_events: 本人が記録" on public.app_events;
create policy "app_events: 本人が記録" on public.app_events
  for insert to authenticated with check (member_id = auth.uid());
drop policy if exists "app_events: 管理者が閲覧" on public.app_events;
create policy "app_events: 管理者が閲覧" on public.app_events
  for select to authenticated using (public.is_admin());

revoke all on public.signup_sources, public.ad_spend, public.app_events from anon;
revoke select, update, delete on public.site_events from anon;

-- ==========================================================================
-- 20261030000000_coach_videos.sql
-- ==========================================================================
-- コーチの解説動画（アプリの中で、音声と線を入れて作った動画）
--   ・保存場所 lesson-videos（非公開）。パスは「会員ID/ファイル名」
--   ・会員本人とスタッフだけが見られる。アップロード・削除はスタッフだけ
--   ・レッスンとして見返せるよう、送ってから6か月で自動削除する（レッスンの文章は残る）
-- 何度実行しても問題ありません。

alter table public.lessons add column if not exists coach_video_path text;
alter table public.lessons add column if not exists coach_video_deleted_at timestamptz;

insert into storage.buckets (id, name, public)
values ('lesson-videos', 'lesson-videos', false)
on conflict (id) do nothing;

drop policy if exists "lesson-videos: 管理者がアップロード" on storage.objects;
create policy "lesson-videos: 管理者がアップロード" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'lesson-videos' and public.is_admin());

drop policy if exists "lesson-videos: 本人と管理者が閲覧" on storage.objects;
create policy "lesson-videos: 本人と管理者が閲覧" on storage.objects
  for select to authenticated
  using (bucket_id = 'lesson-videos' and (public.is_admin() or (storage.foldername(name))[1] = auth.uid()::text));

drop policy if exists "lesson-videos: 管理者が削除" on storage.objects;
create policy "lesson-videos: 管理者が削除" on storage.objects
  for delete to authenticated
  using (bucket_id = 'lesson-videos' and public.is_admin());

-- ==========================================================================
-- 20261031000000_credit_gift.sql
-- ==========================================================================
-- 権利の「無料配布」（こちらのミスのお詫び・特典など）
--   ・お金をいただいて追加する「追加（都度購入など）」と区別して記録する（source = 'gift'）
--   ・スタッフだけが付与できる。有効期限は、ほかの権利と同じく付与した月から半年後の月末
-- 何度実行しても問題ありません。

alter table public.credits drop constraint if exists credits_source_check;
alter table public.credits add constraint credits_source_check
  check (source in ('monthly', 'first_free', 'purchase', 'manual', 'gift'));

create or replace function public.admin_gift_credit(p_member uuid, p_kind text, p_note text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception '権限がありません'; end if;
  if p_kind not in ('video', 'meeting') then raise exception '種類が正しくありません'; end if;
  perform public.add_credits(p_member, p_kind, 1, 'gift', p_note, null);
end;
$$;
revoke execute on function public.admin_gift_credit(uuid, text, text) from public, anon;
grant execute on function public.admin_gift_credit(uuid, text, text) to authenticated;

-- ==========================================================================
-- 20261101000000_theme_month.sql
-- ==========================================================================
-- 今月のテーマ：書いた月を覚えておき、月が変わったらホームではロードマップのテーマに戻す
-- （アプリ側で「書いた月と今の月が同じときだけ、手で書いたテーマを出す」）

alter table public.profiles add column if not exists theme_set_on date;

-- すでに書いてあるテーマは、今月書いたものとして扱う（急に消えないように）
update public.profiles
   set theme_set_on = (now() at time zone 'Asia/Tokyo')::date
 where coalesce(theme, '') <> '' and theme_set_on is null;

-- テーマが変わったら、書いた日を自動で記録する。会員は書いた日を変えられない
create or replace function public.touch_theme_set_on()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.theme is distinct from old.theme then
    new.theme_set_on := case when coalesce(new.theme, '') = '' then null
                             else (now() at time zone 'Asia/Tokyo')::date end;
  elsif new.theme_set_on is distinct from old.theme_set_on
        and not public.is_admin() and not public.is_service_role() then
    raise exception '変更できない項目が含まれています';
  end if;
  return new;
end;
$$;

drop trigger if exists touch_theme_set_on on public.profiles;
create trigger touch_theme_set_on
  before update on public.profiles
  for each row execute function public.touch_theme_set_on();

-- ==========================================================================
-- 20261102000000_announcements_feedback.sql
-- ==========================================================================
-- 会員全体へのお知らせ（アップデート・不具合のお詫び・アンケートなど）と、
-- 会員からの不具合・要望の受付
-- 何度実行しても問題ありません。

-- ---------- お知らせ ----------
-- 送ると、会員がアプリを開いたときに必ずその画面を通る。確認すると次からは出ない
create table if not exists public.announcements (
  id           bigint generated always as identity primary key,
  kind         text not null default 'info' check (kind in ('update', 'apology', 'info', 'question')),
  title        text not null check (char_length(title) between 1 and 80),
  body         text not null default '' check (char_length(body) <= 3000),
  choices      text[] not null default '{}',             -- 選んで答えてもらう選択肢（空なら確認だけ）
  allow_comment boolean not null default false,          -- ひと言の自由記入欄を出すか
  audience     text not null default 'active' check (audience in ('active', 'all')), -- active＝契約中の会員だけ
  active       boolean not null default true,            -- 取り下げると、まだ見ていない人にも出なくなる
  created_by   uuid references public.profiles (id) on delete set null,
  created_at   timestamptz not null default now()
);
alter table public.announcements enable row level security;
drop policy if exists "announcements: 会員が閲覧" on public.announcements;
create policy "announcements: 会員が閲覧" on public.announcements
  for select to authenticated using (active or public.is_admin());
drop policy if exists "announcements: 管理者が作成・変更" on public.announcements;
create policy "announcements: 管理者が作成・変更" on public.announcements
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 会員ごとの確認・回答
create table if not exists public.announcement_reads (
  announcement_id bigint not null references public.announcements (id) on delete cascade,
  member_id       uuid not null references public.profiles (id) on delete cascade,
  read_at         timestamptz not null default now(),
  choice          text check (char_length(choice) <= 100),
  comment         text check (char_length(comment) <= 1000),
  primary key (announcement_id, member_id)
);
alter table public.announcement_reads enable row level security;
drop policy if exists "announcement_reads: 本人が記録" on public.announcement_reads;
create policy "announcement_reads: 本人が記録" on public.announcement_reads
  for insert to authenticated with check (member_id = auth.uid());
drop policy if exists "announcement_reads: 本人と管理者が閲覧" on public.announcement_reads;
create policy "announcement_reads: 本人と管理者が閲覧" on public.announcement_reads
  for select to authenticated using (member_id = auth.uid() or public.is_admin());

-- ---------- 不具合・要望 ----------
create table if not exists public.feedback (
  id          bigint generated always as identity primary key,
  member_id   uuid references public.profiles (id) on delete set null,
  kind        text not null check (kind in ('bug', 'request', 'other')),
  body        text not null check (char_length(body) between 1 and 2000),
  page        text not null default '' check (char_length(page) <= 200),   -- 送ったときに開いていた画面
  device      text not null default '' check (char_length(device) <= 500), -- 端末・ブラウザ（不具合を調べる手がかり）
  status      text not null default 'open' check (status in ('open', 'done')),
  reply       text not null default '' check (char_length(reply) <= 1000), -- スタッフからの返事（会員にも見える）
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists feedback_open_idx on public.feedback (created_at) where status = 'open';
alter table public.feedback enable row level security;
drop policy if exists "feedback: 本人が送信" on public.feedback;
create policy "feedback: 本人が送信" on public.feedback
  for insert to authenticated with check (member_id = auth.uid() and status = 'open' and reply = '');
drop policy if exists "feedback: 本人と管理者が閲覧" on public.feedback;
create policy "feedback: 本人と管理者が閲覧" on public.feedback
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "feedback: 管理者が返事・対応" on public.feedback;
create policy "feedback: 管理者が返事・対応" on public.feedback
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.announcements, public.announcement_reads, public.feedback from anon;

-- ==========================================================================
-- 20261103000000_survey_birthdate.sql
-- ==========================================================================
-- かんたんアンケート：年代のかわりに生年月日を聞く
-- （統計の「年代」は、回答時に生年月日から自動で入れる。これまでの回答の年代はそのまま）
-- 何度実行しても問題ありません。
alter table public.member_survey add column if not exists birth_date date
  check (birth_date is null or (birth_date >= date '1900-01-01' and birth_date <= current_date));

-- ==========================================================================
-- 20261104000000_member_memos.sql
-- ==========================================================================
-- 会員が自分で書くメモ（練習で気づいたこと・覚えておきたいことなど）。コーチも会員詳細で見られる
-- 何度実行しても問題ありません。
create table if not exists public.member_memos (
  id         bigint generated always as identity primary key,
  member_id  uuid not null references public.profiles (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists member_memos_member_idx on public.member_memos (member_id, created_at desc);
alter table public.member_memos enable row level security;
drop policy if exists "member_memos: 本人と管理者が閲覧" on public.member_memos;
create policy "member_memos: 本人と管理者が閲覧" on public.member_memos
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "member_memos: 本人が書く" on public.member_memos;
create policy "member_memos: 本人が書く" on public.member_memos
  for insert to authenticated with check (member_id = auth.uid());
drop policy if exists "member_memos: 本人が直す" on public.member_memos;
create policy "member_memos: 本人が直す" on public.member_memos
  for update to authenticated using (member_id = auth.uid()) with check (member_id = auth.uid());
drop policy if exists "member_memos: 本人が消す" on public.member_memos;
create policy "member_memos: 本人が消す" on public.member_memos
  for delete to authenticated using (member_id = auth.uid());
revoke all on public.member_memos from anon;

-- ==========================================================================
-- 20261105000000_practice_backfill.sql
-- ==========================================================================
-- 練習した日：付け忘れた日をあとから記録できるようにする（60日前まで。これまでは今日と昨日だけ）
-- 何度実行しても問題ありません。
drop policy if exists "roadmap_practice: 本人が記録" on public.roadmap_practice;
create policy "roadmap_practice: 本人が記録" on public.roadmap_practice
  for insert to authenticated
  with check (
    member_id = auth.uid() and public.can_log_roadmap(item_id)
    and practiced_on <= (now() at time zone 'Asia/Tokyo')::date
    and practiced_on >= (now() at time zone 'Asia/Tokyo')::date - 60
  );

-- ==========================================================================
-- 20261106000000_feedback_cancel.sql
-- ==========================================================================
-- 会員が、送った不具合・ご要望を取り消せるようにする（スタッフが対応する前＝未対応のものだけ）
-- 何度実行しても問題ありません。
drop policy if exists "feedback: 本人が取り消し" on public.feedback;
create policy "feedback: 本人が取り消し" on public.feedback
  for delete to authenticated using (member_id = auth.uid() and status = 'open');

-- ==========================================================================
-- 20261108000000_kiwami_plan.sql
-- ==========================================================================
-- 極プラン（仮）：松プランの内容＋可視化カルテ
--   ・導入するかはまだ未定。お客様のプラン選択には表示しない（app/config.js で hidden）
--   ・スタッフが会員のプランとして設定できるように、プランの種類と毎月の回数だけ用意しておく
--   ・毎月の回数は松と同じ（動画2回・面談1回）
-- 何度実行しても問題ありません。

alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles add constraint profiles_plan_check
  check (plan in ('SUBSCRIPTION', 'YOUCAN', 'UME', 'TAKE', 'MATSU', 'KIWAMI'));

insert into public.plan_quotas (plan, video, meeting) values ('KIWAMI', 2, 1)
on conflict (plan) do nothing;

-- ==========================================================================
-- 20261109000000_plan_quotas_meeting.sql
-- ==========================================================================
-- サブスクリプション制（仮：梅・竹・松）を「オンライン面談が中心」の回数に変更（仮決定）
--   梅：面談1回＋動画1回／竹：面談1回＋動画2回／松：面談2回＋動画2回
--   極（松＋可視化カルテ・お客様には非表示）：面談2回＋動画2回
--   ・変更後の回数は、次に権利が付与されるとき（毎月1日）から反映されます。すでに付与済みの権利はそのまま
-- 何度実行しても問題ありません（極プランの SQL をまだ実行していなくても、これだけで大丈夫です）。

alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles add constraint profiles_plan_check
  check (plan in ('SUBSCRIPTION', 'YOUCAN', 'UME', 'TAKE', 'MATSU', 'KIWAMI'));

insert into public.plan_quotas (plan, video, meeting) values
  ('UME', 1, 1), ('TAKE', 2, 1), ('MATSU', 2, 2), ('KIWAMI', 2, 2)
on conflict (plan) do update set video = excluded.video, meeting = excluded.meeting;

-- ==========================================================================
-- 20261110000000_chart_and_milestones.sql
-- ==========================================================================
-- 電子カルテ（指導記録）と、ロードマップの節目の目標
--   ・ロードマップ：各年の 3か月目・6か月目に「中間目標」、12か月目に「目標」を設定できるようにする（何年でもくり返せる）
--   ・カルテ：担当コーチ・いま取り組んでいる課題・指導方針（申し送り）を追加
--   ・指導記録：面談・添削・ドリル設定・引き継ぎなどを、決まった項目で時系列に残す（コーチが変わっても共有できる）
--   ・どれも管理者（スタッフ・コーチ）だけが読み書きできる。会員には見えない（ロードマップの節目の目標だけは会員にも表示）
-- 何度実行しても問題ありません。

-- ロードマップの節目の目標（3・6・12か月目に使う）
alter table public.roadmap_items add column if not exists milestone text not null default '';
alter table public.roadmap_items drop constraint if exists roadmap_items_milestone_len;
alter table public.roadmap_items add constraint roadmap_items_milestone_len check (char_length(milestone) <= 200);

-- カルテの基本項目
alter table public.member_karte add column if not exists coach_name text not null default '';
alter table public.member_karte add column if not exists focus      text not null default '';
alter table public.member_karte add column if not exists policy     text not null default '';
alter table public.member_karte drop constraint if exists member_karte_chart_len;
alter table public.member_karte add constraint member_karte_chart_len
  check (char_length(coach_name) <= 50 and char_length(focus) <= 500 and char_length(policy) <= 1000);

-- 指導記録
create table if not exists public.chart_entries (
  id          uuid primary key default gen_random_uuid(),
  member_id   uuid not null references public.profiles (id) on delete cascade,
  entry_date  date not null default current_date,
  kind        text not null default 'other' check (kind in ('meeting', 'review', 'drill', 'handover', 'other')),
  content     text not null default '' check (char_length(content) <= 2000),     -- やったこと・見たこと（事実）
  issues      text not null default '' check (char_length(issues) <= 1000),      -- 課題・気づき（判断）
  drills      text not null default '' check (char_length(drills) <= 1000),      -- 出したドリル・練習
  next_action text not null default '' check (char_length(next_action) <= 1000), -- 次回対応
  next_done   boolean not null default false,
  created_by  uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists chart_entries_member_idx on public.chart_entries (member_id, entry_date desc, created_at desc);

alter table public.chart_entries enable row level security;
drop policy if exists "chart_entries: 管理者のみ" on public.chart_entries;
create policy "chart_entries: 管理者のみ" on public.chart_entries
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- ==========================================================================
-- 20261111000000_chart_drill_details.sql
-- ==========================================================================
-- 電子カルテとドリル集の項目を追加（スタッフ用資料 2026年10月25日版の運用案に合わせる）
--   ・指導記録：前回からの変化／ドリルを選んだ理由・練習方法／続けること・変えること（理由）／保留中の話
--   ・ロードマップの節目：何ができれば達成とするか
--   ・カウンセリングシート：初回のスイングの状態
--   ・ドリル集：どんな悩みに使うか／どんな人に向くか／練習方法／次へ進む目安／注意点／更新日と更新の履歴
-- 何度実行しても問題ありません。

alter table public.chart_entries add column if not exists changes         text not null default '';
alter table public.chart_entries add column if not exists drill_reason    text not null default '';
alter table public.chart_entries add column if not exists continue_change text not null default '';
alter table public.chart_entries add column if not exists pending         text not null default '';
alter table public.chart_entries drop constraint if exists chart_entries_more_len;
alter table public.chart_entries add constraint chart_entries_more_len check (
  char_length(changes) <= 1000 and char_length(drill_reason) <= 1000 and char_length(continue_change) <= 1000 and char_length(pending) <= 1000);

alter table public.roadmap_items add column if not exists milestone_check text not null default '';
alter table public.roadmap_items drop constraint if exists roadmap_items_milestone_check_len;
alter table public.roadmap_items add constraint roadmap_items_milestone_check_len check (char_length(milestone_check) <= 200);

alter table public.member_karte add column if not exists first_swing text not null default '';
alter table public.member_karte drop constraint if exists member_karte_first_swing_len;
alter table public.member_karte add constraint member_karte_first_swing_len check (char_length(first_swing) <= 500);

alter table public.drills add column if not exists use_for    text not null default '';
alter table public.drills add column if not exists for_who    text not null default '';
alter table public.drills add column if not exists how_to     text not null default '';
alter table public.drills add column if not exists next_step  text not null default '';
alter table public.drills add column if not exists caution    text not null default '';
alter table public.drills add column if not exists updated_at timestamptz not null default now();
alter table public.drills drop constraint if exists drills_info_len;
alter table public.drills add constraint drills_info_len check (
  char_length(use_for) <= 500 and char_length(for_who) <= 500 and char_length(how_to) <= 1000 and char_length(next_step) <= 500 and char_length(caution) <= 500);

-- ドリルの更新履歴（保存するたびに、その時点の内容を残す。いつどの説明を会員に渡したか分かるように）
create table if not exists public.drill_revisions (
  id          uuid primary key default gen_random_uuid(),
  drill_id    uuid not null references public.drills (id) on delete cascade,
  title       text not null default '',
  description text not null default '',
  use_for     text not null default '',
  for_who     text not null default '',
  how_to      text not null default '',
  next_step   text not null default '',
  caution     text not null default '',
  created_by  uuid references public.profiles (id) on delete set null default auth.uid(),
  created_at  timestamptz not null default now()
);
create index if not exists drill_revisions_drill_idx on public.drill_revisions (drill_id, created_at desc);
alter table public.drill_revisions enable row level security;
drop policy if exists "drill_revisions: 管理者のみ" on public.drill_revisions;
create policy "drill_revisions: 管理者のみ" on public.drill_revisions
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- ==========================================================================
-- 20261112000000_staff_assign.sql
-- ==========================================================================
-- 対応者の共有（担当を固定しない運用で、二重対応・対応漏れを防ぐ）
--   ・提出動画：だれが対応中か（claimed_by・claimed_at）
--   ・レッスン：だれが書いたか（created_by。新しく作るレッスンから自動で記録）
--   ・面談：だれが対応するか（staff_id）
-- ※ profiles への外部キーは付けない（付けると、会員名をまとめて読み込む処理が「どちらの会員か分からない」となり失敗するため）
-- 何度実行しても問題ありません。

alter table public.submissions add column if not exists claimed_by uuid;
alter table public.submissions add column if not exists claimed_at timestamptz;
alter table public.lessons     add column if not exists created_by uuid default auth.uid();
alter table public.meetings    add column if not exists staff_id   uuid;

-- 会員が動画を送るときに、対応者の欄を勝手に入れられないようにする
create or replace function public.submissions_clear_claim()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    new.claimed_by := null;
    new.claimed_at := null;
  end if;
  return new;
end $$;
drop trigger if exists submissions_clear_claim on public.submissions;
create trigger submissions_clear_claim before insert on public.submissions
  for each row execute function public.submissions_clear_claim();

-- ==========================================================================
-- 20261113000000_fix_assign_fk.sql
-- ==========================================================================
-- 修正：対応者の共有（20261112000000_staff_assign.sql）で付けた外部キーを外す
--   提出動画・面談・レッスンに profiles への参照が2本になり、会員名をまとめて読み込む処理が
--   「どちらの参照か分からない」となって「読み込みに失敗しました」になっていたため。
--   （レッスンのお知らせメールを送る処理も同じ理由で失敗していた）
-- 列とデータはそのまま残ります。何度実行しても問題ありません。
alter table public.submissions drop constraint if exists submissions_claimed_by_fkey;
alter table public.lessons     drop constraint if exists lessons_created_by_fkey;
alter table public.meetings    drop constraint if exists meetings_staff_id_fkey;

-- ==========================================================================
-- 20261114000000_favorites_quota_settings.sql
-- ==========================================================================
-- 1) 送った動画の「お気に入り」（会員ごとに3つまで。お気に入りの動画は3か月たっても自動で削除しない）
--    ・お気に入りを外すと、ふつうの動画と同じ扱いに戻る（送ってから3か月を過ぎていれば、次の自動削除で消える）
--    ・自動削除（Edge Function purge-old-videos）は、お気に入りを除くように更新済み（再デプロイが必要）
-- 2) プランごとの毎月の回数（plan_quotas）は、管理者がアプリの「設定」から変更できる（表と権限は 20261018000000_credits.sql で作成済み）
-- 何度実行しても問題ありません。

alter table public.submissions add column if not exists favorite_at timestamptz;
create index if not exists submissions_favorite_idx on public.submissions (member_id) where favorite_at is not null;

-- お気に入りを付ける・外す（本人だけ。3つまで。動画が削除済みなら付けられない）
create or replace function public.set_submission_favorite(p_sub uuid, p_on boolean)
returns integer language plpgsql security definer set search_path = public as $$
declare s public.submissions; n integer;
begin
  select * into s from public.submissions where id = p_sub;
  if s.id is null or s.member_id <> auth.uid() then raise exception '動画が見つかりません'; end if;
  if p_on then
    if s.video_deleted_at is not null then raise exception 'この動画はすでに削除されているため、お気に入りにできません'; end if;
    select count(*) into n from public.submissions where member_id = s.member_id and favorite_at is not null and id <> s.id;
    if n >= 3 then raise exception 'お気に入りは3つまでです。どれかを外してから付けてください'; end if;
    update public.submissions set favorite_at = coalesce(favorite_at, now()) where id = s.id;
  else
    update public.submissions set favorite_at = null where id = s.id;
  end if;
  select count(*) into n from public.submissions where member_id = s.member_id and favorite_at is not null;
  return n;
end $$;
revoke all on function public.set_submission_favorite(uuid, boolean) from public;
grant execute on function public.set_submission_favorite(uuid, boolean) to authenticated;

-- ==========================================================================
-- 20261115000000_concierge.sql
-- ==========================================================================
-- コンシェルジュサポート（会員とスタッフの連絡）と、面談の参加リンク・案内
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- 1. 面談の参加リンク（Zoom・Google Meet など）と案内（ミーティングID・パスコードなど）
alter table public.meetings add column if not exists join_url text check (join_url is null or char_length(join_url) <= 500);
alter table public.meetings add column if not exists join_info text not null default '' check (char_length(join_info) <= 1000);

-- 2. コンシェルジュサポートの連絡（1人の会員ごとに1つのやりとり）
create table if not exists public.concierge_messages (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid not null references public.profiles (id) on delete cascade, -- どの会員とのやりとりか
  from_staff boolean not null default false,                                  -- スタッフが送ったものか
  sender_id  uuid default auth.uid(),                                         -- 送った人（profiles への参照は付けない）
  category   text check (category in ('meeting', 'payment', 'app', 'other', 'quick')), -- 会員が選んだ用件
  body       text not null check (char_length(body) between 1 and 1000),
  read_at    timestamptz,                                                     -- 相手が読んだ日時
  created_at timestamptz not null default now()
);
create index if not exists concierge_member_idx on public.concierge_messages (member_id, created_at desc);
create index if not exists concierge_unread_idx on public.concierge_messages (created_at) where read_at is null;
alter table public.concierge_messages enable row level security;

drop policy if exists "concierge: 本人と管理者は閲覧可" on public.concierge_messages;
create policy "concierge: 本人と管理者は閲覧可" on public.concierge_messages
  for select using (member_id = auth.uid() or public.is_admin());
drop policy if exists "concierge: 会員は自分のやりとりに送れる" on public.concierge_messages;
create policy "concierge: 会員は自分のやりとりに送れる" on public.concierge_messages
  for insert with check (member_id = auth.uid() and from_staff = false and category is not null and read_at is null);
drop policy if exists "concierge: 管理者は送れる" on public.concierge_messages;
create policy "concierge: 管理者は送れる" on public.concierge_messages
  for insert with check (public.is_admin() and from_staff = true and read_at is null);

-- 送りすぎを防ぐ（会員は1日20件まで）
create or replace function public.concierge_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not new.from_staff and (select count(*) from public.concierge_messages
      where member_id = new.member_id and from_staff = false and created_at > now() - interval '1 day') >= 20 then
    raise exception '本日はこれ以上送れません。お急ぎの場合はLINEでご連絡ください';
  end if;
  return new;
end;
$$;
drop trigger if exists concierge_limit on public.concierge_messages;
create trigger concierge_limit before insert on public.concierge_messages for each row execute function public.concierge_limit();

-- 読んだしるし：会員はスタッフからの連絡を、スタッフは会員からの連絡を「読んだ」にする
create or replace function public.concierge_mark_read(p_member uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.is_admin() then
    update public.concierge_messages set read_at = now() where member_id = p_member and from_staff = false and read_at is null;
  elsif p_member = auth.uid() then
    update public.concierge_messages set read_at = now() where member_id = auth.uid() and from_staff = true and read_at is null;
  end if;
end;
$$;
revoke execute on function public.concierge_mark_read(uuid) from public, anon;
grant execute on function public.concierge_mark_read(uuid) to authenticated;

-- ==========================================================================
-- 20261116000000_meeting_mode.sql
-- ==========================================================================
-- 面談モード（準備メモ・記録）と、面談の事前アンケート
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。
-- 先に 20261115000000_concierge.sql（コンシェルジュサポート）を実行しておいてください。

-- 1. 面談ごとの準備メモ（スタッフだけ）と、事前アンケートの回答
alter table public.meetings add column if not exists prep_memo text not null default '' check (char_length(prep_memo) <= 1000);
alter table public.meetings add column if not exists pre_done text not null default '' check (char_length(pre_done) <= 600);     -- 今月できたこと
alter table public.meetings add column if not exists pre_trouble text not null default '' check (char_length(pre_trouble) <= 600); -- 困っていること
alter table public.meetings add column if not exists pre_ask text not null default '' check (char_length(pre_ask) <= 600);       -- 面談で聞きたいこと
alter table public.meetings add column if not exists pre_at timestamptz;          -- 事前アンケートに答えた日時
alter table public.meetings add column if not exists pre_reminded_at timestamptz; -- 事前アンケートのお願いを送った日時

-- 2. 会員が事前アンケートに答える（自分の、まだ終わっていない面談だけ）
create or replace function public.submit_meeting_pre(p_meeting uuid, p_done text, p_trouble text, p_ask text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.meetings
     set pre_done = left(coalesce(p_done, ''), 600), pre_trouble = left(coalesce(p_trouble, ''), 600),
         pre_ask = left(coalesce(p_ask, ''), 600), pre_at = now()
   where id = p_meeting and member_id = auth.uid() and status = 'scheduled';
  if not found then raise exception 'この面談のアンケートには答えられません'; end if;
end;
$$;
revoke execute on function public.submit_meeting_pre(uuid, text, text, text) from public, anon;
grant execute on function public.submit_meeting_pre(uuid, text, text, text) to authenticated;

-- 3. 明日の面談で、事前アンケートがまだの会員に、コンシェルジュサポートでお願いを送る（毎日10時）
create or replace function public.remind_meeting_pre()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  n int := 0;
  tomorrow date := (now() at time zone 'Asia/Tokyo')::date + 1;
begin
  if to_regclass('public.concierge_messages') is null then return 0; end if;
  for r in
    select id, member_id, scheduled_at from public.meetings
     where status = 'scheduled' and pre_at is null and pre_reminded_at is null
       and (scheduled_at at time zone 'Asia/Tokyo')::date = tomorrow
  loop
    insert into public.concierge_messages (member_id, from_staff, sender_id, body)
    values (r.member_id, true, null,
      '明日 ' || to_char(r.scheduled_at at time zone 'Asia/Tokyo', 'FMMM/FMDD HH24:MI') || ' からのオンライン面談の前に、事前アンケートへのご回答をお願いします。' || chr(10)
      || 'ホームの「次回の面談」から3分ほどで答えられます。最新のスイング動画もお送りいただくと、面談でより詳しくお話しできます。');
    update public.meetings set pre_reminded_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.remind_meeting_pre() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin perform cron.unschedule('remind-meeting-pre'); exception when others then null; end;
    perform cron.schedule('remind-meeting-pre', '0 1 * * *', 'select public.remind_meeting_pre()'); -- 毎日 10:00（日本時間）
  else
    raise notice 'pg_cron が有効ではないため、事前アンケートの自動のお願いは設定していません';
  end if;
end $$;

-- ==========================================================================
-- 20261117000000_credit_carryover.sql
-- ==========================================================================
-- 権利（動画・面談の回数）の持ち越しを1か月にする
--   ・付与された月の翌月末まで有効（例：11月に付与 → 12月31日まで）
--   ・12か月上達プログラムも回数の管理に入れる（毎月 動画1回。面談はオプションなので0回）
--     毎月の付与は12回まで。12か月目の分は13か月目の月末まで使える
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- 1. 有効期限：付与された月の翌月末
create or replace function public.credit_expiry(p_granted date)
returns date language sql immutable set search_path = '' as $$
  select (date_trunc('month', p_granted) + interval '2 months' - interval '1 day')::date;
$$;

-- 2. 12か月上達プログラムの毎月の回数
insert into public.plan_quotas (plan, video, meeting) values ('YOUCAN', 1, 0)
on conflict (plan) do nothing;

-- 3. 毎月の付与（12か月上達プログラムは12回まで・初回無料面談はサブスクリプション制だけ）
create or replace function public.grant_monthly_for(p_member uuid, p_force boolean default false)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  m date := date_trunc('month', public.jst_today())::date;
  v_video int;
  v_meeting int;
  v_plan text;
  v_created timestamptz;
  v_start timestamptz;
  late_start boolean;
  added int := 0;
begin
  if not public.is_member_active(p_member) then return 0; end if;
  select pq.video, pq.meeting, p.plan, p.created_at into v_video, v_meeting, v_plan, v_created
    from public.profiles p join public.plan_quotas pq on pq.plan = p.plan
   where p.id = p_member;
  if v_plan is null then return 0; end if;   -- 回数の決まりがないプラン

  -- 初回無料オンライン面談（サブスクリプション制で、はじめて契約したときに1回だけ）
  if v_plan <> 'YOUCAN' and not exists (select 1 from public.credits where member_id = p_member and source = 'first_free') then
    perform public.add_credits(p_member, 'meeting', 1, 'first_free', '初回無料オンライン面談', null);
    added := added + 1;
  end if;

  if exists (select 1 from public.credits where member_id = p_member and source = 'monthly' and period = m) then
    return added;
  end if;

  -- 12か月上達プログラム：今回の契約を始めてから、毎月の付与は12回まで（13か月目は付与しない）
  if v_plan = 'YOUCAN' then
    select coalesce(max(e.created_at), v_created) into v_start
      from public.membership_events e where e.member_id = p_member and e.kind = 'start';
    if (select count(distinct c.period) from public.credits c
         where c.member_id = p_member and c.source = 'monthly'
           and c.period >= date_trunc('month', v_start at time zone 'Asia/Tokyo')::date) >= 12 then
      return added;
    end if;
  end if;

  -- 今月の11日以降に契約を始めた場合、今月の分は自動では付与しない
  select exists (
    select 1 from public.membership_events e
    where e.member_id = p_member and e.kind = 'start'
      and (e.created_at at time zone 'Asia/Tokyo')::date >= m
      and extract(day from (e.created_at at time zone 'Asia/Tokyo')) >= 11
  ) into late_start;
  if late_start and not p_force then return added; end if;

  perform public.add_credits(p_member, 'video', v_video, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  perform public.add_credits(p_member, 'meeting', v_meeting, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  return added + v_video + v_meeting;
end;
$$;

-- 4. すでに付与済みで、まだ使っていない権利の期限も、新しい決まり（翌月末）にそろえる
--    ※ すでに半年の期限をご案内しているお客様がいる場合は、この1文は実行しないでください
update public.credits set expires_on = public.credit_expiry(granted_on)
 where used_at is null and expires_on > public.credit_expiry(granted_on);

-- ==========================================================================
-- 20261123000000_security_fixes.sql
-- ==========================================================================
-- セキュリティ・不具合の修正（まとめ）
--   1. 動画提出：会員が「回数に数えない」などの欄を勝手に入れて送れないようにする
--   2. 毎月の権利：同時に開いたときの二重付与を防ぐ（付与の記録 credit_grants を追加）
--   3. 面談の準備メモを、会員から見えない別の表（meeting_prep）に移す
--   4. 動画の保存場所：会員が動画以外・決まった場所以外にファイルを置けないようにする
--   5. is_service_role()：会員が管理者用の処理（全員への付与など）を呼べてしまう問題を直す
--   6. 支払いが一時止まって（past_due）11日以降に戻った会員にも、その月の権利を付与する
--   7. 会員が変更できない項目に、最終利用日時などを追加
--   8. コンシェルジュの連絡：送った日時・送った人を会員が偽れないようにする
--   9. レッスン評価の変更：自分のレッスンにだけ付けられるようにする
--  10. 内部用の関数を、ログインしていない人・会員が直接呼べないようにする
--  11. プランの回数の決まりがない会員は、動画を送れない（すべてのプランに回数あり）
--  12. 日付の判定を日本時間にそろえる
--  14. 自動処理の実行記録（job_runs）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。
--
-- ===== 事前確認（実行の前に、次の SELECT だけを実行してください） =====
-- 契約中なのにプランが空（または回数の決まりがないプラン）の会員は、この修正のあと動画を送れなくなります。
-- 1件でも出てきたら、先に管理画面でその会員のプランを設定してください。
--
--   select p.id, p.name, p.email, p.plan, p.subscription_status, p.access_until
--     from public.profiles p
--    where p.role <> 'admin'
--      and (p.subscription_status in ('active', 'trialing') or p.access_until >= (now() at time zone 'Asia/Tokyo')::date)
--      and not exists (select 1 from public.plan_quotas q where q.plan = p.plan);
-- =====================================================================

-- =========================================================
-- 5. サービスロール（Edge Function・毎日の自動処理）かどうか
--   以前は current_user で判定していたため、security definer の関数の中（current_user が postgres）では
--   会員からの呼び出しでも「サービスロール」と判定されていた。
--   ・Edge Function（service_role のキー）：auth.role() = 'service_role'
--   ・pg_cron・SQL Editor：データベースに直接つなぐので session_user が postgres / supabase_admin
--   ・アプリ（PostgREST）経由：session_user は authenticator なので、上のどちらにもならない
-- =========================================================
create or replace function public.is_service_role()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(auth.role(), '') = 'service_role'
      or session_user in ('postgres', 'supabase_admin');
$$;

-- トリガー（変更できる項目の制限）専用：サービスロール、または security definer の関数（専用の手続き）の中からの変更か
--   会員が直接（PostgREST から）更新すると current_user は authenticated になる。
--   会員が呼べる専用の手続き（アカウント削除の申し込み・最終利用日時の記録など）は、決まった項目だけを変更するので通してよい。
--   ※ security definer にしないこと（current_user で判定するため）。権限の確認（だれが呼べるか）には使わないこと。
create or replace function public.is_trusted_writer()
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.is_service_role()
      or current_user in ('postgres', 'supabase_admin', 'service_role');
$$;
-- トリガーは会員（authenticated）の権限で動くため、会員も実行できる必要がある（中身は判定だけ）
revoke execute on function public.is_trusted_writer() from public, anon;
grant execute on function public.is_trusted_writer() to authenticated, service_role;

-- =========================================================
-- 7. 会員が自分のプロフィールで変更できる項目の制限（最新版）
--   ・最終利用日時（last_seen_at）：会員が直接変えた場合は、今の日時にする（アプリは touch_last_seen() で記録）
--   ・削除の申し込み日時・解約日時・テーマを書いた日も、会員は直接変更できない
-- =========================================================
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_trusted_writer() then
    new.updated_at := now();
    return new;
  end if;

  if public.is_admin() then
    -- 管理者でも Stripe 関連の項目は変更不可（Webhook と食い違わないように）
    if new.stripe_customer_id  is distinct from old.stripe_customer_id
    or new.subscription_id     is distinct from old.subscription_id
    or new.subscription_status is distinct from old.subscription_status
    or new.current_period_end  is distinct from old.current_period_end then
      raise exception '契約情報は Stripe からのみ更新できます';
    end if;
    -- 自分自身の管理者権限は外せない（管理者不在の事故防止）
    if old.id = auth.uid() and new.role is distinct from old.role then
      raise exception '自分の権限は変更できません';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if new.id                      is distinct from old.id
  or new.role                    is distinct from old.role
  or new.email                   is distinct from old.email
  or new.plan                    is distinct from old.plan
  or new.goal                    is distinct from old.goal
  or new.best_score              is distinct from old.best_score
  or new.avg_score               is distinct from old.avg_score
  or new.theme                   is distinct from old.theme
  or new.theme_set_on            is distinct from old.theme_set_on
  or new.next_meeting_at         is distinct from old.next_meeting_at
  or new.meeting_reminded_for    is distinct from old.meeting_reminded_for
  or new.access_until            is distinct from old.access_until
  or new.extra_submissions       is distinct from old.extra_submissions
  or new.extra_submissions_month is distinct from old.extra_submissions_month
  or new.stripe_customer_id      is distinct from old.stripe_customer_id
  or new.subscription_id         is distinct from old.subscription_id
  or new.subscription_status     is distinct from old.subscription_status
  or new.current_period_end      is distinct from old.current_period_end
  or new.deletion_requested_at   is distinct from old.deletion_requested_at
  or new.cancel_at               is distinct from old.cancel_at
  or new.created_at              is distinct from old.created_at then
    raise exception '変更できない項目が含まれています';
  end if;
  -- 最終利用日時は、会員が好きな日時を入れられないようにする（変えようとしたら今の日時）
  if new.last_seen_at is distinct from old.last_seen_at then
    new.last_seen_at := now();
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.guard_profile_account()
returns trigger language plpgsql set search_path = '' as $$
begin
  if public.is_trusted_writer() then return new; end if;
  if new.deletion_requested_at is distinct from old.deletion_requested_at
  or new.cancel_at is distinct from old.cancel_at then
    raise exception '変更できない項目が含まれています';
  end if;
  return new;
end;
$$;

create or replace function public.touch_theme_set_on()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.theme is distinct from old.theme then
    new.theme_set_on := case when coalesce(new.theme, '') = '' then null
                             else (now() at time zone 'Asia/Tokyo')::date end;
  elsif new.theme_set_on is distinct from old.theme_set_on
        and not public.is_admin() and not public.is_trusted_writer() then
    raise exception '変更できない項目が含まれています';
  end if;
  return new;
end;
$$;

create or replace function public.guard_task_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.is_trusted_writer() or public.is_admin() then
    return new;
  end if;
  if new.id         is distinct from old.id
  or new.member_id  is distinct from old.member_id
  or new.title      is distinct from old.title
  or new.detail     is distinct from old.detail
  or new.sort_order is distinct from old.sort_order
  or new.created_at is distinct from old.created_at then
    raise exception '課題の内容は変更できません';
  end if;
  return new;
end;
$$;

-- =========================================================
-- 12. 日付の判定を日本時間にそろえる（jst_today() は 20261018000000_credits.sql で作成済み）
-- =========================================================
create or replace function public.has_active_subscription()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and (subscription_status in ('active', 'trialing') or access_until >= public.jst_today())
  );
$$;

create or replace function public.log_membership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  was_active boolean := false;
  is_active  boolean;
begin
  if new.role = 'admin' then return null; end if;
  if tg_op = 'UPDATE' then
    was_active := old.subscription_status in ('active', 'trialing') or coalesce(old.access_until >= public.jst_today(), false);
  end if;
  is_active := new.subscription_status in ('active', 'trialing') or coalesce(new.access_until >= public.jst_today(), false);
  if was_active is distinct from is_active then
    insert into public.membership_events (member_id, kind) values (new.id, case when is_active then 'start' else 'stop' end);
  end if;
  return null;
end;
$$;

-- =========================================================
-- 1. 動画提出：会員が入れられない欄
--   ・回数に数えない（quota_exempt）・お気に入り・対応日時・取り消し依頼・削除日時・状態・送った日時・対応者は、
--     会員が送るときは必ず初期値にする（トリガー）。提出の条件（RLS）でも確認する
--   ・会員は submissions を直接更新できない（更新は管理者だけ。お気に入り・取り消し依頼は専用の手続き）
-- =========================================================
create or replace function public.submissions_clear_claim()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then
    new.claimed_by := null;
    new.claimed_at := null;
    if not public.is_service_role() then
      new.quota_exempt        := false;
      new.favorite_at         := null;
      new.reviewed_at         := null;
      new.cancel_requested_at := null;
      new.cancel_reason       := '';
      new.video_deleted_at    := null;
      new.status              := 'pending';
      new.created_at          := now();
    end if;
  end if;
  return new;
end $$;
drop trigger if exists submissions_clear_claim on public.submissions;
create trigger submissions_clear_claim before insert on public.submissions
  for each row execute function public.submissions_clear_claim();

drop policy if exists "submissions: 契約中の本人は提出可" on public.submissions;
create policy "submissions: 契約中の本人は提出可" on public.submissions
  for insert to authenticated
  with check (
    member_id = auth.uid()
    and split_part(video_path, '/', 1) = auth.uid()::text
    and status = 'pending'
    and video_deleted_at is null
    and not quota_exempt
    and favorite_at is null
    and reviewed_at is null
    and cancel_requested_at is null
    and claimed_by is null
    and public.can_submit_video()
  );

-- =========================================================
-- 2. 毎月の権利の付与の記録（1人・1か月に1行）
--   ・付与するかどうかは、この記録で決める（権利の行を管理者が削除しても、もう一度付与されない）
--   ・同じ会員の付与は、同時に1つずつ（pg_advisory_xact_lock）
--   ・管理画面の「最終付与」は max(granted_at) を表示する
-- =========================================================
create table if not exists public.credit_grants (
  member_id  uuid not null references public.profiles (id) on delete cascade,
  period     date not null,                       -- どの月の分か（その月の1日）
  granted_at timestamptz not null default now(),
  primary key (member_id, period)
);
create index if not exists credit_grants_time_idx on public.credit_grants (granted_at);
alter table public.credit_grants enable row level security;
drop policy if exists "credit_grants: 管理者は閲覧可" on public.credit_grants;
create policy "credit_grants: 管理者は閲覧可" on public.credit_grants
  for select to authenticated using (public.is_admin());
revoke all on public.credit_grants from anon;
revoke insert, update, delete, truncate on public.credit_grants from authenticated;

-- これまでに付与した月を記録しておく（このあと同じ月がもう一度付与されないように）
insert into public.credit_grants (member_id, period, granted_at)
select c.member_id, c.period, min(c.created_at)
  from public.credits c
 where c.source = 'monthly' and c.period is not null
 group by c.member_id, c.period
on conflict (member_id, period) do nothing;

-- 6. 今回の契約の始まり：はじめての開始、または前回の終了から35日より長く空いてからの再開
--    （支払いが一時止まって（past_due）すぐ戻った場合などは、続けて契約しているものとして扱う）
create or replace function public.membership_fresh_start(p_member uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select max(s.created_at)
    from public.membership_events s
   where s.member_id = p_member and s.kind = 'start'
     and (
       not exists (
         select 1 from public.membership_events b
          where b.member_id = p_member and b.kind = 'start'
            and (b.created_at, b.id) < (s.created_at, s.id))
       or coalesce((
         select max(t.created_at) from public.membership_events t
          where t.member_id = p_member and t.kind = 'stop'
            and (t.created_at, t.id) < (s.created_at, s.id)) < s.created_at - interval '35 days', false)
     );
$$;

create or replace function public.grant_monthly_for(p_member uuid, p_force boolean default false)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  m date;
  v_video int;
  v_meeting int;
  v_plan text;
  v_created timestamptz;
  v_start timestamptz;
  v_rows int;
  added int := 0;
begin
  if p_member is null then return 0; end if;
  -- 同じ会員の付与は同時に1つずつ（ページを開いたとき・動画を送るとき・毎日の自動処理が重なっても二重にならない）
  perform pg_advisory_xact_lock(hashtextextended(p_member::text, 0));
  m := date_trunc('month', public.jst_today())::date;

  if not public.is_member_active(p_member) then return 0; end if;
  select pq.video, pq.meeting, p.plan, p.created_at into v_video, v_meeting, v_plan, v_created
    from public.profiles p join public.plan_quotas pq on pq.plan = p.plan
   where p.id = p_member;
  if v_plan is null then return 0; end if;   -- 回数の決まりがないプラン

  -- 初回無料オンライン面談（サブスクリプション制で、はじめて契約したときに1回だけ）
  if v_plan <> 'YOUCAN' and not exists (select 1 from public.credits where member_id = p_member and source = 'first_free') then
    perform public.add_credits(p_member, 'meeting', 1, 'first_free', '初回無料オンライン面談', null);
    added := added + 1;
  end if;

  -- 今月の分をすでに付与した（付与の記録がある）
  if exists (select 1 from public.credit_grants where member_id = p_member and period = m) then
    return added;
  end if;

  v_start := public.membership_fresh_start(p_member);

  -- 12か月上達プログラム：今回の契約を始めてから、毎月の付与は12回まで（13か月目は付与しない）
  if v_plan = 'YOUCAN' then
    if (select count(*) from public.credit_grants g
         where g.member_id = p_member
           and g.period >= date_trunc('month', coalesce(v_start, v_created) at time zone 'Asia/Tokyo')::date) >= 12 then
      return added;
    end if;
  end if;

  -- 今月の11日以降に契約を始めた場合、今月の分は自動では付与しない
  --   （はじめての契約、または35日より長く空いてからの再開のときだけ。支払いの一時的な停止からの復帰は対象外）
  if v_start is not null
     and (v_start at time zone 'Asia/Tokyo')::date >= m
     and extract(day from (v_start at time zone 'Asia/Tokyo')) >= 11
     and not p_force then
    return added;
  end if;

  -- 動画も面談も0回のプランは何も付与しない（記録も残さず、次回も確認するだけ）
  if coalesce(v_video, 0) + coalesce(v_meeting, 0) <= 0 then return added; end if;

  insert into public.credit_grants (member_id, period) values (p_member, m)
  on conflict (member_id, period) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return added; end if;

  perform public.add_credits(p_member, 'video', v_video, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  perform public.add_credits(p_member, 'meeting', v_meeting, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  return added + v_video + v_meeting;
end;
$$;

-- 管理者：今月分を手動で付与（11日以降に契約した人など）。付与済みかどうかは付与の記録で判定
create or replace function public.admin_grant_month(p_member uuid)
returns integer language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception '権限がありません'; end if;
  if exists (select 1 from public.credit_grants where member_id = p_member and period = date_trunc('month', public.jst_today())::date) then
    raise exception '今月の分はすでに付与されています（追加する場合は「権利を追加」を使ってください）';
  end if;
  return public.grant_monthly_for(p_member, true);
end;
$$;

-- 契約中の全員に今月の権利を付与する（毎日の自動処理・管理画面から呼ぶ。会員は呼べない）
create or replace function public.grant_monthly_credits()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  total int := 0;
begin
  if not (public.is_admin() or public.is_service_role()) then
    raise exception '権限がありません';
  end if;
  for r in select p.id from public.profiles p join public.plan_quotas pq on pq.plan = p.plan loop
    total := total + public.grant_monthly_for(r.id, false);
  end loop;
  return total;
end;
$$;

-- =========================================================
-- 11. 動画を送れるかどうか：回数の決まりがないプラン（プラン未設定など）は送れない
-- =========================================================
create or replace function public.can_submit_video()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if auth.uid() is null then return false; end if;
  if not public.is_member_active(auth.uid()) then return false; end if;
  if exists (select 1 from public.profiles where id = auth.uid() and deletion_requested_at is not null) then return false; end if;
  if not public.has_quota_plan(auth.uid()) then return false; end if;
  perform public.grant_monthly_for(auth.uid(), false);
  return public.available_credits(auth.uid(), 'video') > 0;
end;
$$;

-- =========================================================
-- 3. 面談の準備メモ（スタッフだけが見られる別の表）
-- =========================================================
create table if not exists public.meeting_prep (
  meeting_id uuid primary key references public.meetings (id) on delete cascade,
  memo       text not null default '' check (char_length(memo) <= 4000),
  updated_at timestamptz not null default now()
);
alter table public.meeting_prep enable row level security;
drop policy if exists "meeting_prep: 管理者のみ" on public.meeting_prep;
create policy "meeting_prep: 管理者のみ" on public.meeting_prep
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.meeting_prep from anon;
drop trigger if exists meeting_prep_touch on public.meeting_prep;
create trigger meeting_prep_touch before update on public.meeting_prep
  for each row execute function public.touch_meeting();

-- これまでのメモを移してから、会員にも見える meetings の列を削除する
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'meetings' and column_name = 'prep_memo') then
    execute $q$
      insert into public.meeting_prep (meeting_id, memo, updated_at)
      select id, prep_memo, coalesce(updated_at, now()) from public.meetings where coalesce(prep_memo, '') <> ''
      on conflict (meeting_id) do nothing
    $q$;
    execute 'alter table public.meetings drop column prep_memo';
  end if;
end $$;

-- =========================================================
-- 4. 動画の保存場所（swing-videos）
--   ・会員がアップロードできるのは「自分のID/ファイル名.動画の拡張子」だけ（フォルダの中にフォルダは作れない）
--     アプリは「会員ID/時刻-ランダム.拡張子」で保存する（拡張子は選んだファイルのもの。SwingFrame は mp4）
--   ・動画（video/*）以外は置けない。1本 2GB まで（スマホのスイング動画は通常 数MB〜数百MB）
--   ・どの提出にも使われていないファイルは、purge-old-videos が24時間後に削除する
-- =========================================================
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'storage' and table_name = 'buckets' and column_name = 'allowed_mime_types') then
    execute $q$update storage.buckets
                  set file_size_limit = 2147483648,
                      allowed_mime_types = array['video/*']
                where id = 'swing-videos'$q$;
  else
    raise notice 'storage.buckets に容量・種類の設定の列がないため、Storage の画面で swing-videos の設定をしてください';
  end if;
end $$;

drop policy if exists "swing-videos: 本人がアップロード" on storage.objects;
create policy "swing-videos: 本人がアップロード" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'swing-videos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and name ~* ('^' || auth.uid()::text || '/[a-z0-9_-][a-z0-9._-]{0,110}\.(mp4|mov|m4v|webm|3gp|3g2|qt|mkv|avi)$')
    and public.can_submit_video()
  );

-- =========================================================
-- 8. コンシェルジュの連絡：会員が送るときは、送った日時＝今・送った人＝本人
--   （名前の順でトリガーが動くため、1日20件の確認 concierge_limit より先に動く）
-- =========================================================
create or replace function public.concierge_stamp()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not public.is_admin() and not public.is_service_role() then
    new.created_at := now();
    new.sender_id  := auth.uid();
    new.from_staff := false;
    new.read_at    := null;
  end if;
  return new;
end;
$$;
drop trigger if exists concierge_guard_insert on public.concierge_messages;
create trigger concierge_guard_insert before insert on public.concierge_messages
  for each row execute function public.concierge_stamp();

-- =========================================================
-- 9. レッスンの評価の変更：自分のレッスンにだけ
-- =========================================================
drop policy if exists "lesson_ratings: 本人が変更" on public.lesson_ratings;
create policy "lesson_ratings: 本人が変更" on public.lesson_ratings
  for update to authenticated
  using (member_id = auth.uid())
  with check (
    member_id = auth.uid()
    and exists (select 1 from public.lessons l where l.id = lesson_id and l.member_id = auth.uid())
  );

-- =========================================================
-- 14. 自動処理の実行記録（purge-old-videos など。管理画面に表示する）
-- =========================================================
create table if not exists public.job_runs (
  id     bigserial primary key,
  job    text not null,
  ran_at timestamptz not null default now(),
  ok     boolean not null,
  detail text
);
create index if not exists job_runs_job_idx on public.job_runs (job, ran_at desc);
alter table public.job_runs enable row level security;
drop policy if exists "job_runs: 管理者は閲覧可" on public.job_runs;
create policy "job_runs: 管理者は閲覧可" on public.job_runs
  for select to authenticated using (public.is_admin());
revoke all on public.job_runs from anon;
revoke insert, update, delete, truncate on public.job_runs from authenticated;
grant select, insert on public.job_runs to service_role;
grant usage on sequence public.job_runs_id_seq to service_role;

-- =========================================================
-- 10. 内部用の関数を、ログインしていない人・会員が直接呼べないようにする
--   （アプリからは呼んでいない。動画を送れるか・権利の付与などの中から、管理者の権限で呼ばれる）
-- =========================================================
revoke execute on function public.available_credits(uuid, text) from public, anon, authenticated;
revoke execute on function public.is_member_active(uuid) from public, anon, authenticated;
revoke execute on function public.has_quota_plan(uuid) from public, anon, authenticated;
revoke execute on function public.membership_fresh_start(uuid) from public, anon, authenticated;
grant execute on function public.available_credits(uuid, text) to service_role;
grant execute on function public.is_member_active(uuid) to service_role;
grant execute on function public.has_quota_plan(uuid) to service_role;
grant execute on function public.membership_fresh_start(uuid) to service_role;

-- 会員用の手続き：ログインしていない人からは呼べないように（会員は今までどおり呼べる）
revoke execute on function public.set_submission_favorite(uuid, boolean) from public, anon;
grant execute on function public.set_submission_favorite(uuid, boolean) to authenticated;

-- 作り直した関数の権限（念のため、もう一度そろえる）
revoke execute on function public.grant_monthly_for(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.grant_monthly_credits() from public, anon;
grant execute on function public.grant_monthly_credits() to authenticated, service_role;
revoke execute on function public.admin_grant_month(uuid) from public, anon;
grant execute on function public.admin_grant_month(uuid) to authenticated;
revoke execute on function public.can_submit_video() from public, anon;
grant execute on function public.can_submit_video() to authenticated, service_role;
revoke execute on function public.has_active_subscription() from public, anon;
grant execute on function public.has_active_subscription() to authenticated, service_role;

-- ==========================================================================
-- 20261123100000_staff_tools.sql
-- ==========================================================================
-- スタッフ向けの改善
--   ・コンシェルジュサポート：自動で送る連絡（事前アンケートのお願い・面談のお礼）を「お返事待ち」の判定から外す。「対応不要」にできるようにする
--   ・スタッフが返信したとき、会員にメールで知らせる（1時間に1通まで）ための記録
--   ・面談：記録を保存し直しても、カルテが二重にならないようにする（面談とカルテの記録をつなぐ）
--   ・面談：前日のお知らせメールを面談ごとに記録する／事前アンケートのお願いを「24時間以内の面談」にも送る（毎時）
--   ・面談の長さの初期値を20分に
--   ・カルテの「やったこと・見たこと」を10000文字まで（Zoomの要約が長くても切れないように）
--   ・プロ・コーチごとのZoomの部屋（スタッフだけが見られる）
--   ・スタッフへのまとめメール（1日2回）の送信記録
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。
-- 先に 20261116000000_meeting_mode.sql（面談モード）を実行しておいてください。

-- 1. コンシェルジュサポート：自動の連絡のしるし・メールで知らせた日時
alter table public.concierge_messages add column if not exists is_auto boolean not null default false;
alter table public.concierge_messages add column if not exists emailed_at timestamptz;
alter table public.concierge_messages drop constraint if exists concierge_messages_auto_staff;
alter table public.concierge_messages add constraint concierge_messages_auto_staff check (not is_auto or from_staff);
-- これまでに送った自動の連絡にも、しるしを付ける（事前アンケートのお願い：送った人なし／面談のお礼：決まった文）
update public.concierge_messages set is_auto = true
 where from_staff and not is_auto
   and (sender_id is null or body like '本日はオンライン面談ありがとうございました。%');

-- 会員ごとの「対応不要」にした日時（スタッフだけ）
create table if not exists public.concierge_threads (
  member_id uuid primary key references public.profiles (id) on delete cascade,
  done_at   timestamptz,
  done_by   uuid default auth.uid()
);
alter table public.concierge_threads enable row level security;
drop policy if exists "concierge_threads: 管理者のみ" on public.concierge_threads;
create policy "concierge_threads: 管理者のみ" on public.concierge_threads
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.concierge_threads from anon;

-- 2. 面談
alter table public.meetings alter column duration_min set default 20;
alter table public.meetings add column if not exists reminded_at timestamptz;   -- 前日のお知らせメールを送った日時
alter table public.meetings add column if not exists chart_entry_id uuid references public.chart_entries (id) on delete set null; -- この面談の記録（カルテ）
-- これまでの「前日のお知らせ」の記録を引き継ぐ（同じ面談に二重に送らないように）
update public.meetings m set reminded_at = p.meeting_reminded_for
  from public.profiles p
 where p.id = m.member_id and m.reminded_at is null and p.meeting_reminded_for = m.scheduled_at;

-- 3. カルテの「やったこと・見たこと」を10000文字まで
alter table public.chart_entries drop constraint if exists chart_entries_content_check;
alter table public.chart_entries drop constraint if exists chart_entries_content_len;
alter table public.chart_entries add constraint chart_entries_content_len check (char_length(content) <= 10000);

-- 4. プロ・コーチごとのZoomの部屋（会員には見えない）
create table if not exists public.staff_settings (
  staff_id   uuid primary key references public.profiles (id) on delete cascade,
  zoom_url   text check (zoom_url is null or (char_length(zoom_url) <= 500 and zoom_url ~* '^https?://')),
  zoom_note  text not null default '' check (char_length(zoom_note) <= 1000),  -- ミーティングID・パスコードなど
  updated_at timestamptz not null default now()
);
alter table public.staff_settings enable row level security;
drop policy if exists "staff_settings: 管理者のみ" on public.staff_settings;
create policy "staff_settings: 管理者のみ" on public.staff_settings
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.staff_settings from anon;

-- 5. スタッフへのまとめメールの送信記録（前回からの新しい動画を数えるため）
create table if not exists public.staff_digests (
  id      uuid primary key default gen_random_uuid(),
  sent_at timestamptz not null default now(),
  counts  jsonb not null default '{}'::jsonb
);
create index if not exists staff_digests_sent_idx on public.staff_digests (sent_at desc);
alter table public.staff_digests enable row level security;
drop policy if exists "staff_digests: 管理者は閲覧可" on public.staff_digests;
create policy "staff_digests: 管理者は閲覧可" on public.staff_digests
  for select to authenticated using (public.is_admin());
revoke all on public.staff_digests from anon;

-- 6. 事前アンケートのお願い：明日の面談（10時から）と、24時間以内に始まる面談に送る（毎時）。自動の連絡のしるしを付ける
create or replace function public.remind_meeting_pre()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  n int := 0;
  tomorrow date := (now() at time zone 'Asia/Tokyo')::date + 1;
  after10 boolean := extract(hour from (now() at time zone 'Asia/Tokyo')) >= 10;
begin
  if to_regclass('public.concierge_messages') is null then return 0; end if;
  for r in
    select id, member_id, scheduled_at from public.meetings
     where status = 'scheduled' and pre_at is null and pre_reminded_at is null
       and scheduled_at > now()
       and ((after10 and (scheduled_at at time zone 'Asia/Tokyo')::date = tomorrow)
            or scheduled_at <= now() + interval '24 hours')
  loop
    insert into public.concierge_messages (member_id, from_staff, sender_id, body, is_auto)
    values (r.member_id, true, null,
      case when (r.scheduled_at at time zone 'Asia/Tokyo')::date = tomorrow then '明日 ' else '本日 ' end
      || to_char(r.scheduled_at at time zone 'Asia/Tokyo', 'FMMM/FMDD HH24:MI') || ' からのオンライン面談の前に、事前アンケートへのご回答をお願いします。' || chr(10)
      || 'ホームの「次回の面談」から3分ほどで答えられます。最新のスイング動画もお送りいただくと、面談でより詳しくお話しできます。', true);
    update public.meetings set pre_reminded_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.remind_meeting_pre() from public, anon, authenticated;

-- 7. 会員の「次回の面談」を毎日見直す（終わった面談が「予定」のまま残っても、古い日時が出続けないように）
create or replace function public.refresh_next_meetings()
returns integer language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  with x as (
    select p.id, (select min(m.scheduled_at) from public.meetings m
                   where m.member_id = p.id and m.status = 'scheduled' and m.scheduled_at >= now() - interval '2 hours') as nxt
      from public.profiles p
  )
  update public.profiles p set next_meeting_at = x.nxt
    from x where x.id = p.id and p.next_meeting_at is distinct from x.nxt;
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke execute on function public.refresh_next_meetings() from public, anon, authenticated;
select public.refresh_next_meetings();

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin perform cron.unschedule('remind-meeting-pre'); exception when others then null; end;
    perform cron.schedule('remind-meeting-pre', '5 * * * *', 'select public.remind_meeting_pre()'); -- 毎時5分
    begin perform cron.unschedule('refresh-next-meetings'); exception when others then null; end;
    perform cron.schedule('refresh-next-meetings', '10 15 * * *', 'select public.refresh_next_meetings()'); -- 毎日 0:10（日本時間）
  else
    raise notice 'pg_cron が有効ではないため、事前アンケートのお願い・次回の面談の見直しの自動実行は設定していません';
  end if;
end $$;

-- ==========================================================================
-- 20261124000000_referral_partners.sql
-- ==========================================================================
-- 紹介パートナー（文武遊ちゃんねるの演者など）
--   ・referral_partners：演者の一覧（名前・リンク用のコード）。スタッフの画面で追加・変更する
--   ・かんたんアンケートの「何で知りましたか？」に「文武遊ちゃんねる（YouTube）」を追加し、演者を選べるようにする
--   ・referral_records：契約中の会員がはじめて答えたときの回答を記録する（あとで会員が回答を変えても、この記録は変わらない。スタッフは直せる）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- 演者の一覧
-- =========================================================
create table if not exists public.referral_partners (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 1 and 60),
  code       text not null unique check (code ~ '^[a-z0-9][a-z0-9_-]{0,30}$'),
  active     boolean not null default true,
  sort       integer not null default 0,
  created_at timestamptz not null default now()
);
alter table public.referral_partners enable row level security;
-- 会員はアンケートで選ぶために、公開中の演者の名前だけ見られる
drop policy if exists "referral_partners: 公開中は閲覧可" on public.referral_partners;
create policy "referral_partners: 公開中は閲覧可" on public.referral_partners
  for select to authenticated using (active or public.is_admin());
drop policy if exists "referral_partners: 管理者が管理" on public.referral_partners;
create policy "referral_partners: 管理者が管理" on public.referral_partners
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- =========================================================
-- アンケート：選択肢「文武遊ちゃんねる（YouTube）」と、選んだ演者
-- =========================================================
alter table public.member_survey drop constraint if exists member_survey_referral_check;
alter table public.member_survey add constraint member_survey_referral_check
  check (referral in ('', 'store', 'instagram', 'line', 'youtube', 'bunbu', 'search', 'friend', 'flyer', 'other'));
alter table public.member_survey add column if not exists referral_partner_id uuid references public.referral_partners (id) on delete set null;

-- =========================================================
-- 契約のときの回答の記録（スタッフだけが見られる・直せる）
-- =========================================================
create table if not exists public.referral_records (
  member_id    uuid primary key references public.profiles (id) on delete cascade,
  referral     text not null default '',
  partner_id   uuid references public.referral_partners (id) on delete set null,
  partner_name text,                        -- 記録したときの演者の名前（演者を消しても残る）
  note         text not null default '',
  plan         text,
  recorded_at  timestamptz not null default now(),
  updated_by   uuid,
  updated_at   timestamptz
);
alter table public.referral_records enable row level security;
drop policy if exists "referral_records: 管理者が管理" on public.referral_records;
create policy "referral_records: 管理者が管理" on public.referral_records
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 契約中で、まだ記録がなく、アンケートの「何で知ったか」に答えていれば記録する
create or replace function public.snapshot_referral(p_member uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text; v_partner uuid; v_note text; v_name text; v_plan text;
begin
  if p_member is null or exists (select 1 from public.referral_records where member_id = p_member) then return; end if;
  if not public.is_member_active(p_member) then return; end if;
  select referral, referral_partner_id, referral_note into v_ref, v_partner, v_note
    from public.member_survey where member_id = p_member;
  if coalesce(v_ref, '') = '' then return; end if;
  select name into v_name from public.referral_partners where id = v_partner;
  select plan into v_plan from public.profiles where id = p_member;
  insert into public.referral_records (member_id, referral, partner_id, partner_name, note, plan)
    values (p_member, v_ref, v_partner, v_name, coalesce(v_note, ''), v_plan)
    on conflict (member_id) do nothing;
end;
$$;
revoke execute on function public.snapshot_referral(uuid) from public, anon, authenticated;
grant execute on function public.snapshot_referral(uuid) to service_role;

-- アンケートに答えたとき・契約が始まったときに記録する
create or replace function public.snapshot_referral_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'member_survey' then
    perform public.snapshot_referral(new.member_id);
  else
    perform public.snapshot_referral(new.id);
  end if;
  return null;
end;
$$;
revoke execute on function public.snapshot_referral_trigger() from public, anon, authenticated;

drop trigger if exists member_survey_snapshot_referral on public.member_survey;
create trigger member_survey_snapshot_referral after insert or update on public.member_survey
  for each row execute function public.snapshot_referral_trigger();

drop trigger if exists profiles_snapshot_referral on public.profiles;
create trigger profiles_snapshot_referral after update of plan, subscription_status, access_until on public.profiles
  for each row execute function public.snapshot_referral_trigger();

-- いま契約中で、すでにアンケートに答えている会員の分も記録しておく
select public.snapshot_referral(p.id) from public.profiles p
  where p.role <> 'admin' and not exists (select 1 from public.referral_records r where r.member_id = p.id);

-- ==========================================================================
-- 20261125000000_plan_applications.sql
-- ==========================================================================
-- アプリから hacomono での申込みへの流れ（形1）
--   ・plan_applications：会員がアプリの「このプランを申し込む」を押して、hacomono の申込み画面へ進んだ記録
--     スタッフは hacomono で契約・支払いを確かめてから、アプリでプランを有効にする（確認待ちの一覧に出る）
--   ・紹介の記録（referral_records）は、演者の専用リンクから登録した人なら、そのリンクの演者を使う（アンケートより優先）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- 申込みの記録
-- =========================================================
create table if not exists public.plan_applications (
  member_id    uuid primary key references public.profiles (id) on delete cascade default auth.uid(),
  plan         text not null check (char_length(plan) between 1 and 40),
  applied_at   timestamptz not null default now(),
  confirmed_at timestamptz,
  confirmed_by uuid
);
alter table public.plan_applications enable row level security;
drop policy if exists "plan_applications: 本人と管理者は閲覧可" on public.plan_applications;
create policy "plan_applications: 本人と管理者は閲覧可" on public.plan_applications
  for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "plan_applications: 本人が記録" on public.plan_applications;
create policy "plan_applications: 本人が記録" on public.plan_applications
  for insert to authenticated with check (member_id = auth.uid() or public.is_admin());
drop policy if exists "plan_applications: 本人と管理者が変更" on public.plan_applications;
create policy "plan_applications: 本人と管理者が変更" on public.plan_applications
  for update to authenticated using (member_id = auth.uid() or public.is_admin()) with check (member_id = auth.uid() or public.is_admin());
drop policy if exists "plan_applications: 管理者が削除" on public.plan_applications;
create policy "plan_applications: 管理者が削除" on public.plan_applications
  for delete to authenticated using (public.is_admin());

-- 会員は「確認済み」を付けられない。申し込み直したら、確認待ちに戻る
create or replace function public.plan_applications_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    new.confirmed_at := null;
    new.confirmed_by := null;
    new.applied_at := now();
  end if;
  return new;
end;
$$;
revoke execute on function public.plan_applications_guard() from public, anon, authenticated;
drop trigger if exists plan_applications_guard on public.plan_applications;
create trigger plan_applications_guard before insert or update on public.plan_applications
  for each row execute function public.plan_applications_guard();

-- =========================================================
-- 紹介の記録：専用リンク（signup_sources の bunbu-コード）を優先、なければアンケート
-- =========================================================
create or replace function public.snapshot_referral(p_member uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text; v_partner uuid; v_note text; v_name text; v_plan text; v_src text;
begin
  if p_member is null or exists (select 1 from public.referral_records where member_id = p_member) then return; end if;
  if not public.is_member_active(p_member) then return; end if;
  -- 演者の専用リンクから登録した人
  select source into v_src from public.signup_sources where member_id = p_member;
  if v_src like 'bunbu-%' then
    select id, name into v_partner, v_name from public.referral_partners where code = substr(v_src, 7);
    if v_partner is not null then v_ref := 'bunbu'; v_note := '専用リンクから登録'; end if;
  end if;
  -- それ以外はアンケートの回答
  if v_ref is null then
    select referral, referral_partner_id, referral_note into v_ref, v_partner, v_note
      from public.member_survey where member_id = p_member;
    if coalesce(v_ref, '') = '' then return; end if;
    select name into v_name from public.referral_partners where id = v_partner;
  end if;
  select plan into v_plan from public.profiles where id = p_member;
  insert into public.referral_records (member_id, referral, partner_id, partner_name, note, plan)
    values (p_member, v_ref, v_partner, v_name, coalesce(v_note, ''), v_plan)
    on conflict (member_id) do nothing;
end;
$$;
revoke execute on function public.snapshot_referral(uuid) from public, anon, authenticated;
grant execute on function public.snapshot_referral(uuid) to service_role;

create or replace function public.snapshot_referral_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name in ('member_survey', 'signup_sources') then
    perform public.snapshot_referral(new.member_id);
  else
    perform public.snapshot_referral(new.id);
  end if;
  return null;
end;
$$;
revoke execute on function public.snapshot_referral_trigger() from public, anon, authenticated;

drop trigger if exists signup_sources_snapshot_referral on public.signup_sources;
create trigger signup_sources_snapshot_referral after insert on public.signup_sources
  for each row execute function public.snapshot_referral_trigger();

-- ==========================================================================
-- 20261126000000_plan_application_cancel.sql
-- ==========================================================================
-- プランの申込み：会員が自分の申込み（スタッフの確認前）を取り消せるようにする
--   アプリでは、hacomono で手続きを済ませたと会員が答えたときに申込みを記録する。
--   間違えて押したときは、スタッフが確認する前なら本人が取り消せる。
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。
drop policy if exists "plan_applications: 管理者が削除" on public.plan_applications;
drop policy if exists "plan_applications: 管理者と本人（確認前）が削除" on public.plan_applications;
create policy "plan_applications: 管理者と本人（確認前）が削除" on public.plan_applications
  for delete to authenticated using (public.is_admin() or (member_id = auth.uid() and confirmed_at is null));

-- ==========================================================================
-- 20261127000000_ucan_plans.sql
-- ==========================================================================
-- 料金表（案）に合わせたプランの追加：6か月・9か月上達プログラム（UCANシステム）
--   ・会員のプランに YOUCAN6（6か月）・YOUCAN9（9か月）を設定できるようにする
--   ・毎月の回数：動画1回・ミーティング0回（12か月と同じ）。毎月の付与は契約の月数まで
--   ・月額のプラン（ライト・バランス・プレミアム）の回数は今のまま（UME 1/1・TAKE 2/1・MATSU 2/2）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles add constraint profiles_plan_check
  check (plan in ('SUBSCRIPTION', 'YOUCAN', 'YOUCAN6', 'YOUCAN9', 'UME', 'TAKE', 'MATSU', 'KIWAMI'));

insert into public.plan_quotas (plan, video, meeting) values ('YOUCAN6', 1, 0), ('YOUCAN9', 1, 0)
on conflict (plan) do nothing;

create or replace function public.grant_monthly_for(p_member uuid, p_force boolean default false)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  m date;
  v_video int;
  v_meeting int;
  v_plan text;
  v_created timestamptz;
  v_start timestamptz;
  v_rows int;
  added int := 0;
  v_limit int;
begin
  if p_member is null then return 0; end if;
  -- 同じ会員の付与は同時に1つずつ（ページを開いたとき・動画を送るとき・毎日の自動処理が重なっても二重にならない）
  perform pg_advisory_xact_lock(hashtextextended(p_member::text, 0));
  m := date_trunc('month', public.jst_today())::date;

  if not public.is_member_active(p_member) then return 0; end if;
  select pq.video, pq.meeting, p.plan, p.created_at into v_video, v_meeting, v_plan, v_created
    from public.profiles p join public.plan_quotas pq on pq.plan = p.plan
   where p.id = p_member;
  if v_plan is null then return 0; end if;   -- 回数の決まりがないプラン

  -- 初回無料オンライン面談（サブスクシステムで、はじめて契約したときに1回だけ。UCAN の6・9・12か月は対象外）
  if v_plan not in ('YOUCAN', 'YOUCAN6', 'YOUCAN9') and not exists (select 1 from public.credits where member_id = p_member and source = 'first_free') then
    perform public.add_credits(p_member, 'meeting', 1, 'first_free', '初回無料オンライン面談', null);
    added := added + 1;
  end if;

  -- 今月の分をすでに付与した（付与の記録がある）
  if exists (select 1 from public.credit_grants where member_id = p_member and period = m) then
    return added;
  end if;

  v_start := public.membership_fresh_start(p_member);

  -- 6・9・12か月上達プログラム：今回の契約を始めてから、毎月の付与は契約の月数まで（その次の月は付与しない）
  if v_plan in ('YOUCAN', 'YOUCAN6', 'YOUCAN9') then
    v_limit := case v_plan when 'YOUCAN6' then 6 when 'YOUCAN9' then 9 else 12 end;
    if (select count(*) from public.credit_grants g
         where g.member_id = p_member
           and g.period >= date_trunc('month', coalesce(v_start, v_created) at time zone 'Asia/Tokyo')::date) >= v_limit then
      return added;
    end if;
  end if;

  -- 今月の11日以降に契約を始めた場合、今月の分は自動では付与しない
  --   （はじめての契約、または35日より長く空いてからの再開のときだけ。支払いの一時的な停止からの復帰は対象外）
  if v_start is not null
     and (v_start at time zone 'Asia/Tokyo')::date >= m
     and extract(day from (v_start at time zone 'Asia/Tokyo')) >= 11
     and not p_force then
    return added;
  end if;

  -- 動画も面談も0回のプランは何も付与しない（記録も残さず、次回も確認するだけ）
  if coalesce(v_video, 0) + coalesce(v_meeting, 0) <= 0 then return added; end if;

  insert into public.credit_grants (member_id, period) values (p_member, m)
  on conflict (member_id, period) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return added; end if;

  perform public.add_credits(p_member, 'video', v_video, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  perform public.add_credits(p_member, 'meeting', v_meeting, 'monthly', to_char(m, 'YYYY年FMMM月分'), m);
  return added + v_video + v_meeting;
end;
$$;

-- ==========================================================================
-- 20261128000000_hacomono_link.sql
-- ==========================================================================
-- hacomono との自動連携（API・Webhook）の準備
--   ・hacomono_links：アプリの会員と hacomono の会員の結びつき（メールアドレスで自動、またはスタッフが手動で結ぶ）
--   ・hacomono_plan_map：hacomono のプランと、アプリのプランの対応（スタッフが設定画面で決める）
--   ・hacomono_events：hacomono から届いた知らせ（Webhook）の記録。同じ知らせを二重に処理しないためにも使う
-- アプリのプランと利用できる期限（profiles.plan / access_until）は、サーバーの処理（hacomono-sync・hacomono-webhook）が書き換える
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- 会員の結びつき
-- =========================================================
create table if not exists public.hacomono_links (
  member_id          uuid primary key references public.profiles (id) on delete cascade,
  hacomono_member_id bigint not null unique,
  linked_by          text not null default 'email' check (linked_by in ('email', 'staff')),
  linked_at          timestamptz not null default now(),
  synced_at          timestamptz,
  status             text not null default 'linked' check (status in ('linked', 'active', 'ended', 'none', 'error')),
  detail             text not null default '' check (char_length(detail) <= 500)
);
alter table public.hacomono_links enable row level security;
drop policy if exists "hacomono_links: 管理者" on public.hacomono_links;
create policy "hacomono_links: 管理者" on public.hacomono_links
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.hacomono_links from anon;
grant select, insert, update, delete on public.hacomono_links to authenticated, service_role;

-- =========================================================
-- プランの対応
-- =========================================================
create table if not exists public.hacomono_plan_map (
  hacomono_plan_id   bigint primary key,
  hacomono_plan_name text not null default '' check (char_length(hacomono_plan_name) <= 200),
  app_plan           text not null check (app_plan in ('UME', 'TAKE', 'MATSU', 'KIWAMI', 'YOUCAN', 'YOUCAN6', 'YOUCAN9')),
  months             smallint check (months between 1 and 36),   -- 期間のプラン（UCAN）は月数。月額のプランは空
  updated_at         timestamptz not null default now()
);
alter table public.hacomono_plan_map enable row level security;
drop policy if exists "hacomono_plan_map: 管理者" on public.hacomono_plan_map;
create policy "hacomono_plan_map: 管理者" on public.hacomono_plan_map
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.hacomono_plan_map from anon;
grant select, insert, update, delete on public.hacomono_plan_map to authenticated, service_role;

-- =========================================================
-- 届いた知らせ（Webhook）
-- =========================================================
create table if not exists public.hacomono_events (
  id                 bigint primary key,           -- hacomono の知らせの ID（同じ知らせは1回だけ処理する）
  type               text not null default '',
  hacomono_member_id bigint,
  received_at        timestamptz not null default now(),
  processed_at       timestamptz,
  result             text not null default '' check (char_length(result) <= 500)
);
create index if not exists hacomono_events_received_idx on public.hacomono_events (received_at desc);
alter table public.hacomono_events enable row level security;
drop policy if exists "hacomono_events: 管理者は閲覧可" on public.hacomono_events;
create policy "hacomono_events: 管理者は閲覧可" on public.hacomono_events
  for select to authenticated using (public.is_admin());
revoke all on public.hacomono_events from anon;
revoke insert, update, delete, truncate on public.hacomono_events from authenticated;
grant select, insert, update on public.hacomono_events to service_role;

-- 古い知らせの記録は90日で消す（毎日）
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('purge-hacomono-events') where exists (select 1 from cron.job where jobname = 'purge-hacomono-events');
    perform cron.schedule('purge-hacomono-events', '20 15 * * *', $q$delete from public.hacomono_events where received_at < now() - interval '90 days'$q$);
  end if;
end $$;

-- =========================================================
-- 申込みの「確認済み」は、hacomono の自動連携（サーバーの処理）からも付けられるようにする
-- =========================================================
create or replace function public.plan_applications_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() and not public.is_trusted_writer() then
    new.confirmed_at := null;
    new.confirmed_by := null;
    new.applied_at := now();
  end if;
  return new;
end;
$$;
revoke execute on function public.plan_applications_guard() from public, anon, authenticated;

-- ==========================================================================
-- 20261129000000_meeting_booking.sql
-- ==========================================================================
-- アプリからのオンライン面談の予約（hacomono とつなぐ前の下準備）
--   ・面談は毎時55分から20分（例：18:55〜19:15）。受け付ける時間は、スタッフが曜日ごとに決める（meeting_hours）
--   ・予約は3時間前まで。キャンセルは8時間前まで（それより後のキャンセルは回数を使う）
--   ・毎月20日から、翌月末までの分を受け付ける（19日までは今月末まで）
--   ・面談の回数（権利）を1回使う。回数がなければ予約できない
--   ・1人のプロ・コーチは、1時間の枠（:55〜次の:55 の前まで）にオンライン面談1件まで。担当はアプリが空いている人から自動で決める
--   ・お客様には、プロ・コーチの名前は出さない（空いている時間だけを出す）
-- hacomono とつないだあとは、この予約と同時に hacomono にも予約を入れる（hacomono_reservation_id に記録）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- 1. オンライン面談を担当できるスタッフ（hacomono のスタッフ A・B との対応も）
-- =========================================================
alter table public.staff_settings add column if not exists online_ok boolean not null default false;
alter table public.staff_settings add column if not exists hacomono_instructor_ids bigint[] not null default '{}';

-- =========================================================
-- 2. 面談：どこから予約されたか・hacomono の予約
-- =========================================================
alter table public.meetings add column if not exists booked_via text not null default 'staff';
alter table public.meetings drop constraint if exists meetings_booked_via_check;
alter table public.meetings add constraint meetings_booked_via_check check (booked_via in ('staff', 'app'));
alter table public.meetings add column if not exists hacomono_reservation_id bigint;
alter table public.meetings add column if not exists hacomono_instructor_id bigint;

-- =========================================================
-- 3. 受け付ける時間（曜日ごと・毎時55分の開始時刻）
-- =========================================================
create table if not exists public.meeting_hours (
  weekday    smallint not null check (weekday between 0 and 6),   -- 0:日 1:月 … 6:土
  start_time time not null check (extract(minute from start_time) = 55 and extract(second from start_time) = 0),
  primary key (weekday, start_time)
);
alter table public.meeting_hours enable row level security;
drop policy if exists "meeting_hours: 管理者" on public.meeting_hours;
create policy "meeting_hours: 管理者" on public.meeting_hours
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.meeting_hours from anon;
grant select, insert, update, delete on public.meeting_hours to authenticated, service_role;

-- =========================================================
-- 4. 決まり
-- =========================================================
-- 受け付ける最後の日：20日からは翌月末まで、19日までは今月末まで
create or replace function public.meeting_open_until(p_today date default public.jst_today())
returns date language sql immutable set search_path = '' as $$
  select (date_trunc('month', p_today) + case when extract(day from p_today) >= 20 then interval '2 months' else interval '1 month' end - interval '1 day')::date;
$$;

-- 1時間の枠の始まり（:55 開始の面談は、次の時間の枠。例：18:55 → 19:00 の枠）
create or replace function public.meeting_block(p_at timestamptz)
returns timestamptz language sql immutable set search_path = '' as $$
  select date_trunc('hour', p_at + interval '10 minutes');
$$;

-- その時間に、オンライン面談を担当できるスタッフ（1時間の枠にオンライン面談がまだない人）。空いていなければ null
create or replace function public.meeting_free_staff(p_at timestamptz)
returns uuid language sql stable security definer set search_path = '' as $$
  select s.staff_id
    from public.staff_settings s
    join public.profiles p on p.id = s.staff_id and p.role = 'admin'
   where s.online_ok
     and not exists (
       select 1 from public.meetings m
        where m.staff_id = s.staff_id and m.status in ('scheduled', 'done')
          and public.meeting_block(m.scheduled_at) = public.meeting_block(p_at))
   order by (select count(*) from public.meetings m2
              where m2.staff_id = s.staff_id and m2.status in ('scheduled', 'done')
                and (m2.scheduled_at at time zone 'Asia/Tokyo')::date = (p_at at time zone 'Asia/Tokyo')::date), random()
   limit 1;
$$;

-- 予約できる時間の一覧（会員用。ほかの会員の予約やスタッフの名前は返さない）
create or replace function public.meeting_slots(p_from date, p_to date)
returns table (slot_at timestamptz, available boolean, reason text)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  v_until date := public.meeting_open_until();
  d date;
  h record;
  t timestamptz;
begin
  if v_me is null then return; end if;
  if p_to > v_until then p_to := v_until; end if;
  if p_from < public.jst_today() then p_from := public.jst_today(); end if;
  if p_to - p_from > 62 then p_to := p_from + 62; end if;
  d := p_from;
  while d <= p_to loop
    for h in select start_time from public.meeting_hours where weekday = extract(dow from d) order by start_time loop
      t := (d + h.start_time) at time zone 'Asia/Tokyo';
      slot_at := t;
      if t < now() + interval '3 hours' then
        available := false; reason := '受付終了';
      elsif exists (select 1 from public.meetings m where m.member_id = v_me and m.status = 'scheduled' and public.meeting_block(m.scheduled_at) = public.meeting_block(t)) then
        available := false; reason := '予約済み';
      elsif public.meeting_free_staff(t) is null then
        available := false; reason := '満席';
      else
        available := true; reason := '';
      end if;
      return next;
    end loop;
    d := d + 1;
  end loop;
end;
$$;

-- 予約する（会員）。面談の回数を1回使う
create or replace function public.book_meeting(p_at timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  v_jst timestamp := p_at at time zone 'Asia/Tokyo';
  v_staff uuid;
  v_id uuid;
begin
  if v_me is null then raise exception 'ログインしてください'; end if;
  if not public.is_member_active(v_me) then raise exception 'いまのプランでは予約できません'; end if;
  if extract(minute from v_jst) <> 55 or extract(second from v_jst) <> 0 then raise exception '予約できない時刻です'; end if;
  if not exists (select 1 from public.meeting_hours where weekday = extract(dow from v_jst) and start_time = v_jst::time) then
    raise exception 'この時間は受け付けていません';
  end if;
  if p_at < now() + interval '3 hours' then raise exception '予約は3時間前までです。ほかの時間をお選びください'; end if;
  if v_jst::date > public.meeting_open_until() then raise exception 'この日の受付はまだ始まっていません（毎月20日から翌月分を受け付けます）'; end if;
  -- 同じ時間に2人が予約しても、担当が重ならないように（1時間の枠ごとに順番に処理する）
  perform pg_advisory_xact_lock(hashtextextended('meeting:' || public.meeting_block(p_at)::text, 0));
  if exists (select 1 from public.meetings where member_id = v_me and status = 'scheduled' and public.meeting_block(scheduled_at) = public.meeting_block(p_at)) then
    raise exception 'この時間はすでに予約しています';
  end if;
  v_staff := public.meeting_free_staff(p_at);
  if v_staff is null then raise exception 'この時間は満席になりました。ほかの時間をお選びください'; end if;
  -- 回数（権利）を使う（足りなければ、ここで止まる）
  insert into public.meetings (member_id, scheduled_at, duration_min, status, pay_type, staff_id, booked_via)
  values (v_me, p_at, 20, 'scheduled', 'credit', v_staff, 'app')
  returning id into v_id;
  update public.profiles set next_meeting_at = (
    select min(scheduled_at) from public.meetings where member_id = v_me and status = 'scheduled' and scheduled_at > now() - interval '2 hours')
   where id = v_me;
  return v_id;
exception
  when raise_exception then
    if sqlerrm like '面談の権利が残っていません%' then
      raise exception '面談の回数が残っていません。追加するときは、コンシェルジュサポートからご連絡ください';
    end if;
    raise;
end;
$$;

-- キャンセルする（会員）。8時間前までは回数が戻る。それより後は回数を使う（予約の開始時刻を過ぎたらキャンセルできない）
create or replace function public.cancel_my_meeting(p_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  m record;
  v_late boolean;
begin
  select * into m from public.meetings where id = p_id and member_id = v_me for update;
  if m.id is null then raise exception '予約が見つかりません'; end if;
  if m.status <> 'scheduled' then raise exception 'この予約はキャンセルできません'; end if;
  if m.scheduled_at <= now() then raise exception '開始時刻を過ぎた予約はキャンセルできません'; end if;
  v_late := m.scheduled_at < now() + interval '8 hours';
  update public.meetings set status = 'canceled', updated_at = now() where id = p_id;   -- ここで回数が戻る
  if v_late and m.pay_type = 'credit' then
    -- 8時間を切ったキャンセルは、回数を使ったままにする（使う回数が残っていなければ、そのままキャンセル）
    begin
      perform public.use_credit(v_me, 'meeting', 'meeting', p_id);
    exception when others then null;
    end;
  end if;
  update public.profiles set next_meeting_at = (
    select min(scheduled_at) from public.meetings where member_id = v_me and status = 'scheduled' and scheduled_at > now() - interval '2 hours')
   where id = v_me;
  return case when v_late then 'late' else 'refunded' end;
end;
$$;

revoke execute on function public.meeting_free_staff(timestamptz) from public, anon, authenticated;
revoke execute on function public.meeting_slots(date, date) from public, anon;
grant execute on function public.meeting_slots(date, date) to authenticated;
revoke execute on function public.book_meeting(timestamptz) from public, anon;
grant execute on function public.book_meeting(timestamptz) to authenticated;
revoke execute on function public.cancel_my_meeting(uuid) from public, anon;
grant execute on function public.cancel_my_meeting(uuid) to authenticated;
grant execute on function public.meeting_open_until(date) to authenticated;

-- ==========================================================================
-- 20261130000000_meeting_hacomono_shift.sql
-- ==========================================================================
-- オンライン面談の受付時間を、hacomono のスタッフシフトから作る
--   ・hacomono では、1人のプロ・コーチを「コーチA」「コーチB」の2人のスタッフとして登録している（スタッフコード IN0001 など）
--   ・スタッフの画面で、プロ・コーチごとに A・B のスタッフコードを登録する（hacomono_instructor_codes）
--   ・自動処理（hacomono-schedule）が、hacomono のシフトと予約を読んで、受けられる :55 を meeting_availability に書く
--   ・meeting_availability にデータがあるあいだは、受付時間はこちらを使う（スタッフが決めた meeting_hours は使わない）
--     データがない（hacomono とつなぐ前）あいだは、これまでどおり meeting_hours を使う
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- 1. プロ・コーチごとの hacomono のスタッフコード（A・B）
alter table public.staff_settings add column if not exists hacomono_instructor_codes text[] not null default '{}';

-- 2. hacomono から読んだ「受けられる時間」（プロ・コーチごと・:55 の開始時刻ごと。free_ids＝空いている A・B の hacomono スタッフID）
create table if not exists public.meeting_availability (
  staff_id  uuid not null references public.profiles (id) on delete cascade,
  slot_at   timestamptz not null,
  free_ids  bigint[] not null default '{}',
  synced_at timestamptz not null default now(),
  primary key (staff_id, slot_at)
);
create index if not exists meeting_availability_slot_idx on public.meeting_availability (slot_at);
alter table public.meeting_availability enable row level security;
drop policy if exists "meeting_availability: 管理者は見る" on public.meeting_availability;
create policy "meeting_availability: 管理者は見る" on public.meeting_availability
  for select to authenticated using (public.is_admin());
revoke all on public.meeting_availability from anon, authenticated;
grant select on public.meeting_availability to authenticated;
grant select, insert, update, delete on public.meeting_availability to service_role;

-- 3. 受付時間を hacomono から作っているか
create or replace function public.meeting_from_hacomono()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.meeting_availability);
$$;

-- その :55 を受け付けているか（hacomono から作っているときは、出勤していて空いている人がいるか）
create or replace function public.meeting_slot_open(p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when public.meeting_from_hacomono() then
    exists (select 1 from public.meeting_availability a join public.staff_settings s on s.staff_id = a.staff_id and s.online_ok where a.slot_at = p_at)
  else
    exists (select 1 from public.meeting_hours where weekday = extract(dow from p_at at time zone 'Asia/Tokyo') and start_time = (p_at at time zone 'Asia/Tokyo')::time)
  end;
$$;

-- 4. その時間に担当できるスタッフ（1時間の枠にオンライン面談がまだない人。hacomono から作っているときは、A・B のどちらかが空いている人）
create or replace function public.meeting_free_staff(p_at timestamptz)
returns uuid language sql stable security definer set search_path = '' as $$
  select s.staff_id
    from public.staff_settings s
    join public.profiles p on p.id = s.staff_id and p.role = 'admin'
   where s.online_ok
     and (not public.meeting_from_hacomono()
          or exists (select 1 from public.meeting_availability a where a.staff_id = s.staff_id and a.slot_at = p_at and cardinality(a.free_ids) > 0))
     and not exists (
       select 1 from public.meetings m
        where m.staff_id = s.staff_id and m.status in ('scheduled', 'done')
          and public.meeting_block(m.scheduled_at) = public.meeting_block(p_at))
   order by (select count(*) from public.meetings m2
              where m2.staff_id = s.staff_id and m2.status in ('scheduled', 'done')
                and (m2.scheduled_at at time zone 'Asia/Tokyo')::date = (p_at at time zone 'Asia/Tokyo')::date), random()
   limit 1;
$$;

-- 5. 予約できる時間の一覧（会員用）
create or replace function public.meeting_slots(p_from date, p_to date)
returns table (slot_at timestamptz, available boolean, reason text)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  v_until date := public.meeting_open_until();
  v_haco boolean := public.meeting_from_hacomono();
  t timestamptz;
begin
  if v_me is null then return; end if;
  if p_to > v_until then p_to := v_until; end if;
  if p_from < public.jst_today() then p_from := public.jst_today(); end if;
  if p_to - p_from > 62 then p_to := p_from + 62; end if;
  for t in
    select distinct x.at from (
      select a.slot_at as at
        from public.meeting_availability a join public.staff_settings s on s.staff_id = a.staff_id and s.online_ok
       where v_haco and (a.slot_at at time zone 'Asia/Tokyo')::date between p_from and p_to
      union
      select (d::date + h.start_time) at time zone 'Asia/Tokyo'
        from generate_series(p_from, p_to, interval '1 day') d
        join public.meeting_hours h on h.weekday = extract(dow from d)
       where not v_haco
    ) x order by 1
  loop
    slot_at := t;
    if t < now() + interval '3 hours' then
      available := false; reason := '受付終了';
    elsif exists (select 1 from public.meetings m where m.member_id = v_me and m.status = 'scheduled' and public.meeting_block(m.scheduled_at) = public.meeting_block(t)) then
      available := false; reason := '予約済み';
    elsif public.meeting_free_staff(t) is null then
      available := false; reason := '満席';
    else
      available := true; reason := '';
    end if;
    return next;
  end loop;
end;
$$;

-- 6. 予約する（会員）。担当と、hacomono に入れるときのスタッフ（A・B の空いている方）も決める
create or replace function public.book_meeting(p_at timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  v_jst timestamp := p_at at time zone 'Asia/Tokyo';
  v_staff uuid;
  v_inst bigint;
  v_id uuid;
begin
  if v_me is null then raise exception 'ログインしてください'; end if;
  if not public.is_member_active(v_me) then raise exception 'いまのプランでは予約できません'; end if;
  if extract(minute from v_jst) <> 55 or extract(second from v_jst) <> 0 then raise exception '予約できない時刻です'; end if;
  if not public.meeting_slot_open(p_at) then raise exception 'この時間は受け付けていません'; end if;
  if p_at < now() + interval '3 hours' then raise exception '予約は3時間前までです。ほかの時間をお選びください'; end if;
  if v_jst::date > public.meeting_open_until() then raise exception 'この日の受付はまだ始まっていません（毎月20日から翌月分を受け付けます）'; end if;
  perform pg_advisory_xact_lock(hashtextextended('meeting:' || public.meeting_block(p_at)::text, 0));
  if exists (select 1 from public.meetings where member_id = v_me and status = 'scheduled' and public.meeting_block(scheduled_at) = public.meeting_block(p_at)) then
    raise exception 'この時間はすでに予約しています';
  end if;
  v_staff := public.meeting_free_staff(p_at);
  if v_staff is null then raise exception 'この時間は満席になりました。ほかの時間をお選びください'; end if;
  select a.free_ids[1] into v_inst from public.meeting_availability a where a.staff_id = v_staff and a.slot_at = p_at;
  insert into public.meetings (member_id, scheduled_at, duration_min, status, pay_type, staff_id, booked_via, hacomono_instructor_id)
  values (v_me, p_at, 20, 'scheduled', 'credit', v_staff, 'app', v_inst)
  returning id into v_id;
  update public.profiles set next_meeting_at = (
    select min(scheduled_at) from public.meetings where member_id = v_me and status = 'scheduled' and scheduled_at > now() - interval '2 hours')
   where id = v_me;
  return v_id;
exception
  when raise_exception then
    if sqlerrm like '面談の権利が残っていません%' then
      raise exception '面談の回数が残っていません。追加するときは、コンシェルジュサポートからご連絡ください';
    end if;
    raise;
end;
$$;

revoke execute on function public.meeting_from_hacomono() from public, anon;
grant execute on function public.meeting_from_hacomono() to authenticated;
revoke execute on function public.meeting_slot_open(timestamptz) from public, anon, authenticated;
revoke execute on function public.meeting_free_staff(timestamptz) from public, anon, authenticated;
revoke execute on function public.meeting_slots(date, date) from public, anon;
grant execute on function public.meeting_slots(date, date) to authenticated;
revoke execute on function public.book_meeting(timestamptz) from public, anon;
grant execute on function public.book_meeting(timestamptz) to authenticated;

-- ==========================================================================
-- 20261201000000_concierge_credits.sql
-- ==========================================================================
-- コンシェルジュサポートの用件に「回数の追加」を加える（動画の添削・ミーティングの回数を追加したいとき）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。
alter table public.concierge_messages drop constraint if exists concierge_messages_category_check;
alter table public.concierge_messages add constraint concierge_messages_category_check
  check (category in ('meeting', 'payment', 'app', 'credits', 'other', 'quick'));

-- ==========================================================================
-- 20261202000000_hacomono_oauth.sql
-- ==========================================================================
-- hacomono の API の鍵（アクセストークン・リフレッシュトークン）をしまう場所
--   ・スタッフ画面の「hacomono とつなぐ」で hacomono にログイン・同意すると、サーバー（hacomono-oauth）がここに保存する
--   ・アクセストークンは2時間で切れるので、サーバーがリフレッシュトークンで自動で延長する（リフレッシュトークンは30日。延長のたびに30日に戻る）
--   ・会員・スタッフの画面からは読めない（サーバーだけが読み書きする）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

create table if not exists public.hacomono_oauth (
  id            smallint primary key default 1 check (id = 1),   -- 1行だけ
  access_token  text,
  refresh_token text,
  expires_at    timestamptz,          -- アクセストークンの期限
  scope         text,
  connected_by  uuid,                 -- つないだスタッフ
  connected_at  timestamptz,
  refreshed_at  timestamptz,
  last_error    text
);
alter table public.hacomono_oauth enable row level security;
revoke all on public.hacomono_oauth from anon, authenticated;
grant select, insert, update, delete on public.hacomono_oauth to service_role;

-- 「hacomono とつなぐ」を押してから戻ってくるまでの、一時的な合言葉（10分で使えなくなる）
create table if not exists public.hacomono_oauth_states (
  state         text primary key,
  code_verifier text not null,
  nonce         text not null,
  created_by    uuid,
  created_at    timestamptz not null default now()
);
alter table public.hacomono_oauth_states enable row level security;
revoke all on public.hacomono_oauth_states from anon, authenticated;
grant select, insert, update, delete on public.hacomono_oauth_states to service_role;

-- ==========================================================================
-- 20261203000000_drill_library.sql
-- ==========================================================================
-- ドリルの図書館（仮の案）：評価項目（F）とドリルの対応表・お手本の動画・お気に入り
--   ・ドリルに番号（D-001 など）・種類（イメージ・道具・家トレ・タオル・体だけ・アプローチ）・お手本の動画（15〜30秒）を付ける
--     （これまでの動画は「長い解説」として使う）
--   ・評価項目（F-001〜）：P1〜P10 のポジションごとの「直すところ」と合言葉。どのドリルが同じ行（その項目を直すドリル）かを結ぶ
--   ・会員はドリルを5つまで、コーチの解説動画を3つまでお気に入りにできる（お気に入りの解説動画は自動で削除しない）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- 1. ドリルに番号・種類・お手本の動画
-- =========================================================
alter table public.drills add column if not exists code text;
alter table public.drills add column if not exists kind text not null default 'other';
alter table public.drills add column if not exists clip_path text;
alter table public.drills drop constraint if exists drills_kind_check;
alter table public.drills add constraint drills_kind_check check (kind in ('image', 'tool', 'home', 'towel', 'body', 'approach', 'other'));
alter table public.drills drop constraint if exists drills_code_check;
alter table public.drills add constraint drills_code_check check (code is null or code ~ '^[A-Z]{1,3}-[0-9]{1,4}$');
alter table public.drills drop constraint if exists drills_clip_path_check;
alter table public.drills add constraint drills_clip_path_check check (clip_path is null or clip_path ~ '^drills/[A-Za-z0-9._-]{1,120}$');
create unique index if not exists drills_code_key on public.drills (code) where code is not null;

-- お手本の動画も、長い解説と同じ決まりで見られるようにする（届いている契約中の会員と管理者）
create or replace function public.can_view_drill_file(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.drills d
    where (d.video_path = p_path or d.clip_path = p_path) and public.can_view_drill(d.id)
  );
$$;

-- =========================================================
-- 2. 評価項目（F）と、同じ行のドリル
-- =========================================================
create table if not exists public.drill_focus (
  code       text primary key check (code ~ '^F-[0-9]{1,4}$'),
  position   text not null default '' check (char_length(position) <= 20),   -- P1〜P10・全体・アプローチなど
  title      text not null check (char_length(title) between 1 and 200),      -- 直すところ（評価項目）
  keyword    text not null default '' check (char_length(keyword) <= 100),    -- 合言葉
  sort       integer not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists public.drill_focus_links (
  focus_code text not null references public.drill_focus (code) on update cascade on delete cascade,
  drill_id   uuid not null references public.drills (id) on delete cascade,
  primary key (focus_code, drill_id)
);
create index if not exists drill_focus_links_drill_idx on public.drill_focus_links (drill_id);

alter table public.drill_focus enable row level security;
alter table public.drill_focus_links enable row level security;
drop policy if exists "drill_focus: ログイン中は閲覧" on public.drill_focus;
create policy "drill_focus: ログイン中は閲覧" on public.drill_focus for select to authenticated using (true);
drop policy if exists "drill_focus: 管理者は編集" on public.drill_focus;
create policy "drill_focus: 管理者は編集" on public.drill_focus for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "drill_focus_links: 管理者" on public.drill_focus_links;
create policy "drill_focus_links: 管理者" on public.drill_focus_links for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.drill_focus, public.drill_focus_links from anon;
grant select, insert, update, delete on public.drill_focus, public.drill_focus_links to authenticated, service_role;

-- =========================================================
-- 3. お気に入りのドリル（1人5つまで。動画は複製しない＝しおり）
-- =========================================================
create table if not exists public.drill_favorites (
  member_id  uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  drill_id   uuid not null references public.drills (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (member_id, drill_id)
);
alter table public.drill_favorites enable row level security;
drop policy if exists "drill_favorites: 本人は閲覧・削除" on public.drill_favorites;
create policy "drill_favorites: 本人は閲覧・削除" on public.drill_favorites for select to authenticated using (member_id = auth.uid() or public.is_admin());
drop policy if exists "drill_favorites: 本人は追加" on public.drill_favorites;
create policy "drill_favorites: 本人は追加" on public.drill_favorites for insert to authenticated with check (member_id = auth.uid() and public.can_view_drill(drill_id));
drop policy if exists "drill_favorites: 本人は外す" on public.drill_favorites;
create policy "drill_favorites: 本人は外す" on public.drill_favorites for delete to authenticated using (member_id = auth.uid());
revoke all on public.drill_favorites from anon;
grant select, insert, delete on public.drill_favorites to authenticated;
grant select, insert, update, delete on public.drill_favorites to service_role;

create or replace function public.drill_favorites_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('drill-fav:' || new.member_id::text, 0));
  if (select count(*) from public.drill_favorites where member_id = new.member_id) >= 5 then
    raise exception 'お気に入りのドリルは5つまでです。ほかのドリルのお気に入りを外してから、もう一度お試しください';
  end if;
  return new;
end;
$$;
drop trigger if exists drill_favorites_limit on public.drill_favorites;
create trigger drill_favorites_limit before insert on public.drill_favorites for each row execute function public.drill_favorites_limit();

-- =========================================================
-- 4. お気に入りの解説動画（1人3つまで。お気に入りは自動で削除しない）
-- =========================================================
alter table public.lessons add column if not exists coach_video_favorite_at timestamptz;

create or replace function public.set_coach_video_favorite(p_lesson uuid, p_on boolean)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  l record;
begin
  if v_me is null then raise exception 'ログインしてください'; end if;
  perform pg_advisory_xact_lock(hashtextextended('coach-fav:' || v_me::text, 0));
  select id, member_id, coach_video_path, coach_video_deleted_at, coach_video_favorite_at into l
    from public.lessons where id = p_lesson for update;
  if l.id is null or l.member_id <> v_me then raise exception 'レッスンが見つかりません'; end if;
  if not p_on then
    update public.lessons set coach_video_favorite_at = null where id = p_lesson;
    return 'off';
  end if;
  if l.coach_video_path is null or l.coach_video_deleted_at is not null then raise exception 'この解説動画は、保存期間を過ぎたため削除されています'; end if;
  if l.coach_video_favorite_at is not null then return 'on'; end if;
  if (select count(*) from public.lessons where member_id = v_me and coach_video_favorite_at is not null) >= 3 then
    raise exception 'お気に入りの解説動画は3つまでです。ほかの解説動画のお気に入りを外してから、もう一度お試しください';
  end if;
  update public.lessons set coach_video_favorite_at = now() where id = p_lesson;
  return 'on';
end;
$$;
revoke execute on function public.set_coach_video_favorite(uuid, boolean) from public, anon;
grant execute on function public.set_coach_video_favorite(uuid, boolean) to authenticated;

-- ==========================================================================
-- 20261223000000_swing_scores.sql
-- ==========================================================================
-- スイング採点：コーチが P1〜P10 の場面ごとに「クラブ・上半身・下半身」を100点満点で採点する
--   ・scores   … {"P1":[クラブ,上半身,下半身], ...}（0〜100。未採点は null）
--   ・comments … {"P4":"コメント"}（会員に表示）
--   ・drills   … {"P4":"ドリルのID"}（おすすめドリル。その会員に届いたドリルから選ぶ）
--   ・会員は自分の採点だけ見られる。付ける・直す・消すのは管理者（コーチ）だけ
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

create table if not exists public.swing_scores (
  id         uuid primary key default gen_random_uuid(),
  member_id  uuid not null references public.profiles (id) on delete cascade,
  lesson_id  uuid references public.lessons (id) on delete set null,
  scored_on  date not null default current_date,
  scores     jsonb not null default '{}'::jsonb check (jsonb_typeof(scores) = 'object'),
  comments   jsonb not null default '{}'::jsonb check (jsonb_typeof(comments) = 'object'),
  drills     jsonb not null default '{}'::jsonb check (jsonb_typeof(drills) = 'object'),
  note       text not null default '' check (char_length(note) <= 1000),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists swing_scores_member_idx on public.swing_scores (member_id, scored_on desc, created_at desc);

alter table public.swing_scores enable row level security;
drop policy if exists "swing_scores: 本人と管理者は閲覧" on public.swing_scores;
create policy "swing_scores: 本人と管理者は閲覧" on public.swing_scores for select to authenticated
  using (member_id = auth.uid() or public.is_admin());
drop policy if exists "swing_scores: 管理者は追加" on public.swing_scores;
create policy "swing_scores: 管理者は追加" on public.swing_scores for insert to authenticated with check (public.is_admin());
drop policy if exists "swing_scores: 管理者は変更" on public.swing_scores;
create policy "swing_scores: 管理者は変更" on public.swing_scores for update to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists "swing_scores: 管理者は削除" on public.swing_scores;
create policy "swing_scores: 管理者は削除" on public.swing_scores for delete to authenticated using (public.is_admin());

grant select, insert, update, delete on public.swing_scores to authenticated;

-- ==========================================================================
-- 20261224000000_submission_est_distance.sql
-- ==========================================================================
-- 動画を送るときに、そのクラブの推定飛距離（ヤード）を入力してもらう（任意）
--   ・スイング採点の総合点（飛距離 20％）に使う。コーチは採点画面で、直近3回の中央値を見て直せる
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

alter table public.submissions add column if not exists est_distance smallint;
alter table public.submissions drop constraint if exists submissions_est_distance_check;
alter table public.submissions add constraint submissions_est_distance_check check (est_distance is null or est_distance between 10 and 400);

-- 画面からすぐ使えるように、API の設定を読み直す
notify pgrst, 'reload schema';

-- ==========================================================================
-- 20261225000000_swing_criteria_private.sql
-- ==========================================================================
-- スイング採点：採点基準と、体の事情のメモを、スタッフだけが読める場所に移す
--   ・swing_criteria … 採点基準（チェック項目・配点・お客様向けの言い方）。オルタイム独自の基準なので、プログラムには書かずここに置く
--                       中身は、別にお渡しする「採点基準の登録用のSQL」で入れる（GitHub には置かない）
--   ・swing_private  … 必須の免除（理由・体の事情のメモ）。会員本人にも見せない
--   ・swing_scores.summary … 会員の画面に出す結果（コーチが保存するときに計算する。採点基準の文と配点は入れない）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

create table if not exists public.swing_criteria (
  id    text primary key check (id ~ '^P([1-9]|10)-[0-9]{1,2}$'),
  p     text not null check (p ~ '^P([1-9]|10)$'),
  part  text not null check (char_length(part) between 1 and 20),
  pts   smallint not null check (pts between 1 and 20),
  text  text not null check (char_length(text) between 1 and 200),
  easy  text not null check (char_length(easy) between 1 and 200),
  sort  integer not null default 0
);
alter table public.swing_criteria enable row level security;
drop policy if exists "swing_criteria: 管理者だけ" on public.swing_criteria;
create policy "swing_criteria: 管理者だけ" on public.swing_criteria for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.swing_criteria from anon;
grant select, insert, update, delete on public.swing_criteria to authenticated;

create table if not exists public.swing_private (
  member_id  uuid primary key references public.profiles (id) on delete cascade,
  exempt     jsonb not null default '[]'::jsonb check (jsonb_typeof(exempt) = 'array'),
  updated_at timestamptz not null default now()
);
alter table public.swing_private enable row level security;
drop policy if exists "swing_private: 管理者だけ" on public.swing_private;
create policy "swing_private: 管理者だけ" on public.swing_private for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.swing_private from anon;
grant select, insert, update, delete on public.swing_private to authenticated;

alter table public.swing_scores add column if not exists summary jsonb;

-- これまで採点の行に入れていた免除（体の事情のメモ）を、スタッフだけが読める表に移して、採点の行からは消す
insert into public.swing_private (member_id, exempt)
select distinct on (member_id) member_id, scores -> 'exempt'
from public.swing_scores
where scores ? 'exempt' and jsonb_typeof(scores -> 'exempt') = 'array'
order by member_id, scored_on desc, created_at desc
on conflict (member_id) do nothing;
update public.swing_scores set scores = scores - 'exempt' where scores ? 'exempt';

notify pgrst, 'reload schema';

-- ==========================================================================
-- 20261226000000_first_meeting_video.sql
-- ==========================================================================
-- 初回の決まり（原則、動画が先）
-- 事前アンケートのお願い（毎日10:00）で、まだ動画が1本もない会員には「明日までに1本」と一言足す。
-- 中身は 20261123100000_staff_tools.sql の remind_meeting_pre と同じで、最後の一文だけ変えている。
create or replace function public.remind_meeting_pre()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  r record;
  n int := 0;
  tomorrow date := (now() at time zone 'Asia/Tokyo')::date + 1;
  after10 boolean := extract(hour from (now() at time zone 'Asia/Tokyo')) >= 10;
  novideo boolean;
begin
  if to_regclass('public.concierge_messages') is null then return 0; end if;
  for r in
    select id, member_id, scheduled_at from public.meetings
     where status = 'scheduled' and pre_at is null and pre_reminded_at is null
       and scheduled_at > now()
       and ((after10 and (scheduled_at at time zone 'Asia/Tokyo')::date = tomorrow)
            or scheduled_at <= now() + interval '24 hours')
  loop
    novideo := not exists (select 1 from public.submissions s where s.member_id = r.member_id);
    insert into public.concierge_messages (member_id, from_staff, sender_id, body, is_auto)
    values (r.member_id, true, null,
      case when (r.scheduled_at at time zone 'Asia/Tokyo')::date = tomorrow then '明日 ' else '本日 ' end
      || to_char(r.scheduled_at at time zone 'Asia/Tokyo', 'FMMM/FMDD HH24:MI') || ' からのオンライン面談の前に、事前アンケートへのご回答をお願いします。' || chr(10)
      || 'ホームの「次回の面談」から3分ほどで答えられます。'
      || case when novideo
           then 'まだスイング動画が届いていないので、面談の前に1本お送りください。スイングを見たうえでお話しできます（間に合わなくても大丈夫です。面談で撮り方をお伝えします）。'
           else '最新のスイング動画もお送りいただくと、面談でより詳しくお話しできます。' end, true);
    update public.meetings set pre_reminded_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke execute on function public.remind_meeting_pre() from public, anon, authenticated;

-- ==========================================================================
-- 20261229000000_credit_carryover_2months.sql
-- ==========================================================================
-- 権利（動画・ミーティングの回数）の持ち越しを2か月にする
--   ・付与された月の「翌々月末」まで有効（例：1月に付与 → 3月31日まで）
--   ・まだ運用前なので、使っていない回数の期限もこの決まりにそろえる
--   ・期間のプラン（6・9・12か月上達プログラム）の受講期限は、最後の月の分を使えるように「月数＋2か月目の月末」になる
--     （受講期限はアプリの hacomono 連携の処理で決める。supabase/functions/_shared/hacomono.ts）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

create or replace function public.credit_expiry(p_granted date)
returns date language sql immutable set search_path = '' as $$
  select (date_trunc('month', p_granted) + interval '3 months' - interval '1 day')::date;
$$;

-- 使っていない回数の期限を、新しい決まりにそろえる（運用前のため、延ばす方向だけ）
update public.credits set expires_on = public.credit_expiry(granted_on)
 where used_at is null and expires_on < public.credit_expiry(granted_on);

-- ==========================================================================
-- 20261230000000_review_fixes.sql
-- ==========================================================================
-- 見直しで見つかった回数（ミーティングの権利）まわりの直し（docs/見直しの結果_2026-12.md の ①②③）
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

-- =========================================================
-- ① 予約には「ミーティングの日まで期限が残っている回数」を使う
--    （先に期限が切れる回数を使うと、キャンセルで戻ってきたときにはもう使えない）
--    そういう回数がないときだけ、今使える回数の中から期限が近いものを使う
-- =========================================================
create or replace function public.use_credit_for(p_member uuid, p_kind text, p_ref_type text, p_ref_id uuid, p_need_until date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  cid uuid;
begin
  select id into cid from public.credits
   where member_id = p_member and kind = p_kind and used_at is null
     and expires_on >= greatest(public.jst_today(), coalesce(p_need_until, public.jst_today()))
   order by expires_on, granted_on, created_at
   limit 1 for update skip locked;
  if cid is null then
    return public.use_credit(p_member, p_kind, p_ref_type, p_ref_id);
  end if;
  update public.credits set used_at = now(), used_ref_type = p_ref_type, used_ref_id = p_ref_id where id = cid;
  return cid;
end;
$$;
revoke execute on function public.use_credit_for(uuid, text, text, uuid, date) from public, anon, authenticated;

-- =========================================================
-- ①② ミーティングの回数の出し入れ
--   ・8時間を切ったキャンセル（cancel_my_meeting）では、使った回数をそのまま使ったままにする
--     （いったん戻して別の回数を使い直すと、期限切れの回数が戻ってきて2つ減ることがあった）
--   ・すでに回数が付いている予約に、もう1つ付けない（キャンセルから「予定」に戻したとき）
-- =========================================================
create or replace function public.credits_on_meeting()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  had boolean := false;
  hold boolean := false;
begin
  if tg_op in ('UPDATE', 'DELETE') then had := old.pay_type = 'credit' and old.status <> 'canceled'; end if;
  if tg_op in ('INSERT', 'UPDATE') then hold := new.pay_type = 'credit' and new.status <> 'canceled'; end if;
  if had and not hold then
    -- 8時間を切ったキャンセルのときは戻さない（cancel_my_meeting が印を付ける）
    if tg_op = 'UPDATE' and coalesce(current_setting('app.keep_credit', true), '') = old.id::text then return null; end if;
    perform public.release_credit('meeting', old.id);
  end if;
  if hold and not had then
    if not exists (select 1 from public.credits where used_ref_type = 'meeting' and used_ref_id = new.id) then
      perform public.use_credit_for(new.member_id, 'meeting', 'meeting', new.id, (new.scheduled_at at time zone 'Asia/Tokyo')::date);
    end if;
  end if;
  return null;
end;
$$;

create or replace function public.cancel_my_meeting(p_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := auth.uid();
  m record;
  v_late boolean;
begin
  select * into m from public.meetings where id = p_id and member_id = v_me for update;
  if m.id is null then raise exception '予約が見つかりません'; end if;
  if m.status <> 'scheduled' then raise exception 'この予約はキャンセルできません'; end if;
  if m.scheduled_at <= now() then raise exception '開始時刻を過ぎた予約はキャンセルできません'; end if;
  v_late := m.scheduled_at < now() + interval '8 hours';
  -- 8時間を切ったキャンセルは、使った回数をそのまま使ったままにする（この処理の中だけの印）
  if v_late then perform set_config('app.keep_credit', p_id::text, true); end if;
  update public.meetings set status = 'canceled', updated_at = now() where id = p_id;
  if v_late then perform set_config('app.keep_credit', '', true); end if;
  update public.profiles set next_meeting_at = (
    select min(scheduled_at) from public.meetings where member_id = v_me and status = 'scheduled' and scheduled_at > now() - interval '2 hours')
   where id = v_me;
  return case when v_late then 'late' else 'refunded' end;
end;
$$;
revoke execute on function public.cancel_my_meeting(uuid) from public, anon;
grant execute on function public.cancel_my_meeting(uuid) to authenticated;

-- =========================================================
-- ③ 申し込みの「確認済み」を会員が自分で付けられないようにする
--    （security definer のトリガーの中では current_user が postgres になり、
--      「信頼できる書き込み」と見なされていたため、ふつうの権限で動かす）
-- =========================================================
create or replace function public.plan_applications_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if not public.is_admin() and not public.is_trusted_writer() then
    new.confirmed_at := null;
    new.confirmed_by := null;
    new.applied_at := now();
  end if;
  return new;
end;
$$;
revoke execute on function public.plan_applications_guard() from public, anon, authenticated;

-- =========================================================
-- 会員の動画ファイルの保存：1日に20本まで（回数が1つでもあると、何本でも保存できていた）
--   ふつうは1回の提出で1本。送り直しや失敗を見込んでも、1日20本あれば足りる
-- =========================================================
drop policy if exists "swing-videos: 本人がアップロード" on storage.objects;
create policy "swing-videos: 本人がアップロード" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'swing-videos'
    and (storage.foldername(name))[1] = auth.uid()::text
    and name ~* ('^' || auth.uid()::text || '/[a-z0-9_-][a-z0-9._-]{0,110}\.(mp4|mov|m4v|webm|3gp|3g2|qt|mkv|avi)$')
    and public.can_submit_video()
    and (select count(*) from storage.objects o
          where o.bucket_id = 'swing-videos' and (storage.foldername(o.name))[1] = auth.uid()::text
            and o.created_at > now() - interval '1 day') < 20
  );

-- =========================================================
-- 送った動画のお気に入り（3つまで）：同時に押しても3つを超えないように、会員ごとに順番に処理する
-- =========================================================
create or replace function public.set_submission_favorite(p_sub uuid, p_on boolean)
returns integer language plpgsql security definer set search_path = '' as $$
declare s public.submissions; n integer;
begin
  select * into s from public.submissions where id = p_sub;
  if s.id is null or s.member_id <> auth.uid() then raise exception '動画が見つかりません'; end if;
  perform pg_advisory_xact_lock(hashtext('fav:' || s.member_id::text));
  if p_on then
    if s.video_deleted_at is not null then raise exception 'この動画はすでに削除されているため、お気に入りにできません'; end if;
    select count(*) into n from public.submissions where member_id = s.member_id and favorite_at is not null and id <> s.id;
    if n >= 3 then raise exception 'お気に入りは3つまでです。どれかを外してから付けてください'; end if;
    update public.submissions set favorite_at = coalesce(favorite_at, now()) where id = s.id;
  else
    update public.submissions set favorite_at = null where id = s.id;
  end if;
  select count(*) into n from public.submissions where member_id = s.member_id and favorite_at is not null;
  return n;
end $$;
revoke all on function public.set_submission_favorite(uuid, boolean) from public, anon;
grant execute on function public.set_submission_favorite(uuid, boolean) to authenticated;

notify pgrst, 'reload schema';
