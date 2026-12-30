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

notify pgrst, 'reload schema';
