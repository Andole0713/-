#!/usr/bin/env python3
# supabase/migrations/ の SQL を古い順に1本にまとめ、supabase/setup_all.sql を作り直す
# （新しい Supabase プロジェクトを最初から準備するときに、SQL Editor で1回実行するためのファイル）
# 使い方：python3 scripts/build_setup_all.py
import glob, os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
files = sorted(glob.glob(os.path.join(ROOT, 'supabase', 'migrations', '*.sql')))
head = '''-- ==========================================================================
-- 新しい Supabase プロジェクトを、最初から一度に準備する SQL
--   これまでの supabase/migrations/ の SQL（%d本）を、古い順に1本にまとめたものです。
--   新しいプロジェクトの SQL Editor に、このファイルの中身をすべて貼り付けて「Run」を押してください。
--   （「破壊的な操作が含まれています」と出たら「Run query」を押して大丈夫です）
--   ※ すでに使っているプロジェクトでは実行しないでください（新しいプロジェクト専用）。
--   ※ 元の SQL を直したときは、このファイルも作り直します（scripts/build_setup_all.py）。
-- ==========================================================================

-- 定期実行（pg_cron）と、サーバーの処理を呼ぶ仕組み（pg_net）を使えるようにする
do $$ begin
  begin create extension if not exists pg_cron with schema pg_catalog; exception when others then raise notice 'pg_cron を有効にできませんでした：%%', sqlerrm; end;
  begin create extension if not exists pg_net with schema extensions; exception when others then raise notice 'pg_net を有効にできませんでした：%%', sqlerrm; end;
end $$;
''' % len(files)
parts = [head]
for f in files:
    parts.append(f'\n-- ==========================================================================\n-- {os.path.basename(f)}\n-- ==========================================================================\n')
    parts.append(open(f, encoding='utf-8').read().rstrip() + '\n')
out = os.path.join(ROOT, 'supabase', 'setup_all.sql')
open(out, 'w', encoding='utf-8').write(''.join(parts))
print(f'{out} を作りました（{len(files)}本）')
