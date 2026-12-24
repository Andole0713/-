-- 動画を送るときに、そのクラブの推定飛距離（ヤード）を入力してもらう（任意）
--   ・スイング採点の総合点（飛距離 20％）に使う。コーチは採点画面で、直近3回の中央値を見て直せる
-- Supabase の SQL Editor でこのファイルの中身を実行してください（何度実行しても大丈夫です）。

alter table public.submissions add column if not exists est_distance smallint;
alter table public.submissions drop constraint if exists submissions_est_distance_check;
alter table public.submissions add constraint submissions_est_distance_check check (est_distance is null or est_distance between 10 and 400);

-- 画面からすぐ使えるように、API の設定を読み直す
notify pgrst, 'reload schema';
