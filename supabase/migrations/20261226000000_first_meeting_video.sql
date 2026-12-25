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
