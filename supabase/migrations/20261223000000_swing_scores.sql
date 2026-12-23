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
