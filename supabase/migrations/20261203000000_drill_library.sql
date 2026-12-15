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
