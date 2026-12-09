// hacomono とつなぐ（API の鍵を受け取る）
//   ・スタッフ画面から POST { action: "start" }      … hacomono のログイン・同意画面の URL を返す（ログイン中の管理者だけ）
//   ・hacomono から GET ?code=…&state=…            … 同意のあと hacomono がここに戻す。鍵を受け取って保存し、スタッフ画面に戻す
//   ・スタッフ画面から POST { action: "status" }     … つながっているか
//   ・スタッフ画面から POST { action: "disconnect" } … 保存した鍵を消す
// hacomono の開発アプリケーションの「リダイレクトURL」には、この関数の URL を登録する：
//   https://<プロジェクトID>.supabase.co/functions/v1/hacomono-oauth
// 必要な環境変数：HACOMONO_BRAND・HACOMONO_CLIENT_ID・HACOMONO_CLIENT_SECRET・SITE_URL（任意：HACOMONO_ADMIN_DOMAIN・HACOMONO_SCOPE）
// デプロイ：supabase functions deploy hacomono-oauth --no-verify-jwt（hacomono からの戻りにはログイン情報が付かないため。呼び出し元はこの中で確認する）
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { authorizeUrl, exchangeCode, expiresAt, oauthConfig, pkcePair, randomString } from "../_shared/hacomono_auth.ts";

const env = (k: string) => Deno.env.get(k) ?? "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const STATE_TTL_MS = 10 * 60_000;
// アプリの場所（SITE_URL が未設定なら、いまの会員サイト）
const SITE = (env("SITE_URL") || "https://andole0713.github.io/-/app").replace(/\/+$/, "");

function cors(): Record<string, string> {
  let origin = "*";
  try { origin = new URL(SITE).origin; } catch { /* 未設定 */ }
  return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" };
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors(), "Content-Type": "application/json" } });

// 結果を持たせて、スタッフ画面（#/admin/hacomono）に戻す
//（supabase.co のドメインでは HTML の画面を出せないため、案内はアプリの画面で出す）
function page(title: string, message: string, ok: boolean): Response {
  const site = SITE;
  if (!site) return new Response(`${title}\n${message}`, { status: ok ? 200 : 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const q = new URLSearchParams({ hacomono: ok ? "connected" : "error", ...(ok ? {} : { msg: message.slice(0, 300) }) });
  return new Response(null, { status: 302, headers: { Location: `${site}/#/admin/hacomono?${q.toString()}`, "Cache-Control": "no-store" } });
}

async function adminId(req: Request): Promise<string | null> {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await db.auth.getUser(token);
  if (!data?.user) return null;
  const { data: p } = await db.from("profiles").select("role").eq("id", data.user.id).maybeSingle();
  return p?.role === "admin" ? data.user.id : null;
}

async function handleCallback(url: URL): Promise<Response> {
  const err = url.searchParams.get("error");
  if (err) return page("つなげませんでした", `hacomono で許可されませんでした（${url.searchParams.get("error_description") || err}）。もう一度「hacomono とつなぐ」からやり直してください。`, false);
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!code || !state) return page("つなげませんでした", "hacomono から必要な情報が届きませんでした。もう一度「hacomono とつなぐ」からやり直してください。", false);
  // 合言葉は1回だけ使える（使ったら消す）
  const { data: st } = await db.from("hacomono_oauth_states").delete().eq("state", state).select("code_verifier, created_by, created_at").maybeSingle();
  if (!st || Date.now() - Date.parse(st.created_at) > STATE_TTL_MS) {
    return page("つなげませんでした", "時間が経ちすぎたか、別の画面から始めた可能性があります。もう一度スタッフ画面の「hacomono とつなぐ」から始めてください。", false);
  }
  const cfg = oauthConfig(env);
  try {
    const t = await exchangeCode({ domain: cfg.domain, clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: cfg.redirectUri, code, verifier: st.code_verifier });
    const now = new Date().toISOString();
    const { error } = await db.from("hacomono_oauth").upsert({
      id: 1, access_token: t.access_token, refresh_token: t.refresh_token ?? null, expires_at: expiresAt(t), scope: t.scope ?? null,
      connected_by: st.created_by, connected_at: now, refreshed_at: now, last_error: null,
    });
    if (error) throw error;
    await db.from("job_runs").insert({ job: "hacomono-oauth", ok: true, detail: "hacomono とつなぎました" });
    return page("hacomono とつながりました", "アプリが hacomono の情報を読めるようになりました。まもなくスタッフ画面に戻ります。", true);
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await db.from("job_runs").insert({ job: "hacomono-oauth", ok: false, detail: msg });
    return page("つなげませんでした", `${msg}。hacomono の開発アプリケーションの「リダイレクトURL」と、Supabase に入れたクライアントID・シークレットをお確かめください。`, false);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors() });
  const url = new URL(req.url);
  if (req.method === "GET") return handleCallback(url);
  if (req.method !== "POST") return reply({ error: "この呼び出し方はできません" }, 405);

  const me = await adminId(req);
  if (!me) return reply({ error: "この操作はできません" }, 403);
  let body: { action?: string } = {};
  try { body = await req.json(); } catch { /* 空 */ }
  const cfg = oauthConfig(env);

  if (body.action === "status") {
    const { data, error } = await db.from("hacomono_oauth").select("expires_at, connected_at, refreshed_at, last_error, scope, refresh_token").eq("id", 1).maybeSingle();
    if (error) return reply({ error: "データベースの設定（20261202000000_hacomono_oauth.sql）がまだです" }, 500);
    return reply({
      configured: { brand: !!cfg.brand, clientId: !!cfg.clientId, clientSecret: !!cfg.clientSecret },
      redirectUri: cfg.redirectUri,
      connected: !!data?.refresh_token, connectedAt: data?.connected_at ?? null, refreshedAt: data?.refreshed_at ?? null,
      expiresAt: data?.expires_at ?? null, lastError: data?.last_error ?? null, scope: data?.scope ?? null,
    });
  }
  if (body.action === "start") {
    if (!cfg.domain || !cfg.clientId || !cfg.clientSecret) return reply({ error: "hacomono の接続情報（HACOMONO_BRAND・HACOMONO_CLIENT_ID・HACOMONO_CLIENT_SECRET）を Supabase に登録してください" }, 400);
    const { verifier, challenge } = await pkcePair();
    const state = randomString(24);
    const nonce = randomString(16);
    // 古い合言葉は片づける
    await db.from("hacomono_oauth_states").delete().lt("created_at", new Date(Date.now() - STATE_TTL_MS).toISOString());
    const { error } = await db.from("hacomono_oauth_states").insert({ state, code_verifier: verifier, nonce, created_by: me });
    if (error) return reply({ error: "データベースの設定（20261202000000_hacomono_oauth.sql）がまだです" }, 500);
    return reply({ url: authorizeUrl({ domain: cfg.domain, clientId: cfg.clientId, redirectUri: cfg.redirectUri, scope: cfg.scope, state, nonce, challenge }) });
  }
  if (body.action === "disconnect") {
    await db.from("hacomono_oauth").delete().eq("id", 1);
    await db.from("job_runs").insert({ job: "hacomono-oauth", ok: true, detail: "hacomono との接続を解除しました" });
    return reply({ ok: true });
  }
  return reply({ error: "action が正しくありません" }, 400);
});
