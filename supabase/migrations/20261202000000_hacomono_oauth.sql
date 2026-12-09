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
