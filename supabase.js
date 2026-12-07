// ブラウザに置いてよい Supabase Project URL / Publishable key のみを使用します。
// Secret key / service_role key は絶対にここへ置かないでください。
const SUPABASE_URL = "https://nzztbmllyskylqbidapp.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_zP45LHBW-4KZDwoCV8yrjw_TT47x9-i";

let client = null;

export async function connectSupabase() {
  if (!window.supabase?.createClient) {
    throw new Error("Supabaseライブラリを読み込めませんでした。ページを再読み込みしてください。");
  }
  client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
  const { error } = await client.from("rooms").select("id").limit(1);
  if (error) {
    client = null;
    throw error;
  }
  return true;
}

export function getSupabaseClient() { return client; }

export async function rpc(name, args) {
  if (!client) throw new Error("Supabaseに接続されていません。");
  const { data, error } = await client.rpc(name, args);
  if (error) throw error;
  return data;
}
