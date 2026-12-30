// hacomono の API の鍵（アクセストークン）を受け取る・延長する（OAuth 2.0 の Authorization Code Grant＋PKCE）
// 仕様の出典：hacomono for Developers「スタートガイド／APIトークン発行」
//   ・接続画面（ログイン・同意）：https://{管理サイトドメイン}/#/oauth/login?response_type=code&client_id=…&redirect_uri=…&scope=…&state=…&nonce=…&code_challenge=…&code_challenge_method=S256
//   ・鍵の受け取り・延長      ：POST https://{管理サイトドメイン}/api/oauth/token（JSON）
//   ・管理サイトドメインは、ブランドコードなら「{ブランドコード}-admin.hacomono.jp」（独自ドメインのときは HACOMONO_ADMIN_DOMAIN で指定）
//   ・アクセストークンは初期値で2時間、リフレッシュトークンは30日（延長するたびに、また30日になる）
//   ・code（認可コード）の有効期限は1分
// 外部のライブラリに頼らない（Deno でも Node でも動く）
import { HacomonoClient, HacomonoError } from "./hacomono.ts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type TokenResponse = { access_token: string; token_type?: string; refresh_token?: string; scope?: string; created_at?: number; expires_in?: number; id_token?: string };

// アプリが使う範囲（スコープ）。hacomono の開発アプリケーションで選んだものと同じにする
export const DEFAULT_SCOPE = ["openid", "MasterRead", "MemberRead", "ReservationRead", "ReservationReservationsChoiceReserve", "ReservationReservationsCancel"].join(" ");
const DEFAULT_ACCESS_SEC = 2 * 3600;

export function adminDomain(brand: string, override = ""): string {
  if (override) return override.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!/^[a-z0-9-]+$/i.test(brand)) throw new HacomonoError("ブランドコードの形が正しくありません");
  return `${brand}-admin.hacomono.jp`;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function randomString(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
// PKCE：code_verifier（43文字以上のランダムな文字列）と、その SHA-256 を Base64URL にした code_challenge
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomString(48);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: b64url(digest) };
}

export function authorizeUrl(o: { domain: string; clientId: string; redirectUri: string; scope?: string; state: string; nonce: string; challenge: string }): string {
  const q = new URLSearchParams({
    response_type: "code", client_id: o.clientId, redirect_uri: o.redirectUri, scope: o.scope || DEFAULT_SCOPE,
    state: o.state, nonce: o.nonce, code_challenge: o.challenge, code_challenge_method: "S256",
  });
  return `https://${o.domain}/#/oauth/login?${q.toString()}`;
}

async function postToken(domain: string, body: Record<string, string>, fetcher: FetchLike): Promise<TokenResponse> {
  const res = await fetcher(`https://${domain}/api/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* JSON 以外 */ }
  if (!res.ok || !data.access_token) {
    const why = String(data.error_description || data.error || text.slice(0, 120) || res.status);
    throw new HacomonoError(`hacomono の鍵を受け取れませんでした（${res.status}）：${why}`, res.status);
  }
  return data as unknown as TokenResponse;
}

export function exchangeCode(o: { domain: string; clientId: string; clientSecret: string; redirectUri: string; code: string; verifier: string }, fetcher: FetchLike = fetch) {
  return postToken(o.domain, { grant_type: "authorization_code", client_id: o.clientId, client_secret: o.clientSecret, redirect_uri: o.redirectUri, code: o.code, code_verifier: o.verifier }, fetcher);
}
export function refreshTokens(o: { domain: string; clientId: string; clientSecret: string; refreshToken: string }, fetcher: FetchLike = fetch) {
  return postToken(o.domain, { grant_type: "refresh_token", client_id: o.clientId, client_secret: o.clientSecret, refresh_token: o.refreshToken }, fetcher);
}

// アクセストークンの期限（expires_in があればそれ、なければ発行時刻＋2時間）
export function expiresAt(t: TokenResponse, nowMs = Date.now()): string {
  const base = t.created_at ? t.created_at * 1000 : nowMs;
  return new Date(base + (t.expires_in ?? DEFAULT_ACCESS_SEC) * 1000).toISOString();
}

// ---------- 保存した鍵を使う（Supabase の hacomono_oauth 表。サーバーだけが読み書きできる） ----------
// deno-lint-ignore no-explicit-any
type Db = any;
type Env = (k: string) => string;
export type OAuthRow = { access_token: string | null; refresh_token: string | null; expires_at: string | null; scope?: string | null };

export function oauthConfig(env: Env) {
  const brand = env("HACOMONO_BRAND");
  return {
    brand,
    domain: brand || env("HACOMONO_ADMIN_DOMAIN") ? adminDomain(brand, env("HACOMONO_ADMIN_DOMAIN")) : "",
    clientId: env("HACOMONO_CLIENT_ID"),
    clientSecret: env("HACOMONO_CLIENT_SECRET"),
    redirectUri: env("HACOMONO_REDIRECT_URI") || `${env("SUPABASE_URL").replace(/\/+$/, "")}/functions/v1/hacomono-oauth`,
    scope: env("HACOMONO_SCOPE") || DEFAULT_SCOPE,
  };
}

// 使えるアクセストークンを返す。期限の5分前を過ぎていれば、リフレッシュトークンで延長して保存する
export async function getAccessToken(db: Db, env: Env, fetcher: FetchLike = fetch, nowMs = Date.now()): Promise<string> {
  if (env("HACOMONO_API_TOKEN")) return env("HACOMONO_API_TOKEN");   // 固定の鍵が設定されていれば、それを使う（試験用）
  const cfg = oauthConfig(env);
  if (!cfg.domain || !cfg.clientId || !cfg.clientSecret) throw new HacomonoError("hacomono の接続情報（HACOMONO_BRAND・HACOMONO_CLIENT_ID・HACOMONO_CLIENT_SECRET）がまだ設定されていません");
  const { data: row, error } = await db.from("hacomono_oauth").select("access_token, refresh_token, expires_at").eq("id", 1).maybeSingle();
  if (error) throw new HacomonoError(`hacomono の鍵を読み込めません：${error.message}`);
  if (!row?.refresh_token && !row?.access_token) throw new HacomonoError("hacomono とまだつながっていません。スタッフ画面の「hacomono 連携」で「hacomono とつなぐ」を押してください");
  if (row.access_token && row.expires_at && Date.parse(row.expires_at) - nowMs > 5 * 60_000) return row.access_token;
  if (!row.refresh_token) throw new HacomonoError("hacomono の鍵の期限が切れました。スタッフ画面の「hacomono とつなぐ」をもう一度押してください");
  try {
    const t = await refreshTokens({ domain: cfg.domain, clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: row.refresh_token }, fetcher);
    await db.from("hacomono_oauth").update({
      access_token: t.access_token, refresh_token: t.refresh_token || row.refresh_token, expires_at: expiresAt(t, nowMs),
      scope: t.scope ?? null, refreshed_at: new Date(nowMs).toISOString(), last_error: null,
    }).eq("id", 1);
    return t.access_token;
  } catch (e) {
    // ほかの処理（webhook・毎日の確認・シフトの読み込み）が同時に鍵を新しくしていたら、そちらの鍵を使う
    //（hacomono が古い鍵を使えなくする場合に、つながりが切れないように）
    const { data: again } = await db.from("hacomono_oauth").select("access_token, refresh_token, expires_at").eq("id", 1).maybeSingle();
    if (again?.access_token && again.refresh_token !== row.refresh_token && again.expires_at && Date.parse(again.expires_at) - Date.now() > 60_000) return again.access_token;
    const msg = e instanceof Error ? e.message : String(e);
    await db.from("hacomono_oauth").update({ last_error: msg.slice(0, 300) }).eq("id", 1);
    throw new HacomonoError(`${msg}。スタッフ画面の「hacomono とつなぐ」をもう一度押してください`);
  }
}

// hacomono の Admin API を呼ぶための入口（鍵の延長も含めて用意する）
export async function connectClient(db: Db, env: Env, fetcher: FetchLike = fetch): Promise<HacomonoClient> {
  const token = await getAccessToken(db, env, fetcher);
  return new HacomonoClient(env("HACOMONO_BRAND"), token, fetcher, env("HACOMONO_API_BASE") || undefined);
}
