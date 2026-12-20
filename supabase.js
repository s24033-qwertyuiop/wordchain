// ブラウザに置いてよい Supabase Project URL / Publishable key のみを使用します。
// Secret key / service_role key は絶対にここへ置かないでください。
const SUPABASE_URL = "https://nzztbmllyskylqbidapp.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_zP45LHBW-4KZDwoCV8yrjw_TT47x9-i";

let client = null;

function withConnectionTimeout(promise, stage, timeoutMs = 15000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        stage + "が15秒以内に完了しませんでした。通信環境またはSupabase側の設定を確認してください。"
      )), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

export async function connectSupabase() {
  // HTML側のCDNフォールバック完了を待ってからクライアントを初期化する。
  if (window.__wcSupabaseReady) await window.__wcSupabaseReady;
  if (!window.supabase?.createClient) {
    throw new Error("Supabaseライブラリを読み込めませんでした。ページを再読み込みしてください。");
  }
  client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
  const { data: sessionData, error: sessionError } = await withConnectionTimeout(client.auth.getSession(), "セッション確認");
  if (sessionError) throw sessionError;
  if (!sessionData.session) {
    const { error: signInError } = await withConnectionTimeout(client.auth.signInAnonymously(), "ゲストログイン");
    if (signInError) {
      client = null;
      throw new Error(`匿名ログインに失敗しました。SupabaseのAuthenticationでAnonymous Sign-Insを有効にしてください。(${signInError.message})`);
    }
  }
  // ルーム情報は wc2_* RPC 経由で取得するため、rooms テーブルへの
  // 直接SELECT権限を接続条件にしない（RLSで直接読み取りを閉じても動作）。
  return true;
}

export function getSupabaseClient() { return client; }

export async function getAuthUser() {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { data, error } = await withConnectionTimeout(client.auth.getUser(), "ユーザー情報取得");
  if (error) throw error;
  return data.user;
}

// ゲストの現在のユーザーIDを維持したまま、メールアドレスとパスワードを登録する。
export async function upgradeGuestAccount(email, password) {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { data, error } = await client.auth.updateUser({ email, password });
  if (error) throw error;
  return data.user;
}

export async function signInWithEmail(email, password) {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data.user;
}

// 登録アカウントをログアウトし、新しいゲストセッションへ切り替える。
export async function signOutToGuest() {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { error: signOutError } = await client.auth.signOut();
  if (signOutError) throw signOutError;
  const { data, error } = await client.auth.signInAnonymously();
  if (error) throw error;
  return data.user;
}


export async function rpc(name, args) {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { data, error } = await client.rpc(name, args);
  if (error) throw error;
  return data;
}