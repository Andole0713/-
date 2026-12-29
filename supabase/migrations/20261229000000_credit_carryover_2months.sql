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
