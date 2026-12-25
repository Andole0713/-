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
