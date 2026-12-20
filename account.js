import { } from "./common.js";

export function createAccountController(dependencies) {
  const { state, $, getSupabaseClient, getPlayerName, upgradeGuestAccount, signOutToGuest, signInWithEmail, showScreen, escapeHtml } = dependencies;

// ==========================================
// Account: guest upgrade / email sign-in
// ==========================================
async function syncProfileName(user, preferredName = "") {
  if (!user) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("wc_profiles")
    .select("display_name")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) throw error;

  const savedName = String(data?.display_name || "").trim();
  const name = (savedName || preferredName || getPlayerName() || "Player").slice(0, 16);
  if (!savedName) {
    const { error: saveError } = await client.from("wc_profiles").upsert(
      { user_id: user.id, display_name: name }, { onConflict: "user_id" }
    );
    if (saveError) throw saveError;
  }
  if ($("player")) $("player").value = name;
  localStorage.setItem("wc_player_name", name);
  if ($("profileDisplayName")) $("profileDisplayName").textContent = name;
}

async function saveProfileName() {
  if (!state.connected || !state.accountUser) return;
  const name = getPlayerName();
  if (!name) return;
  localStorage.setItem("wc_player_name", name);
  try {
    const client = getSupabaseClient();
    const { error } = await client.from("wc_profiles").upsert(
      { user_id: state.accountUser.id, display_name: name }, { onConflict: "user_id" }
    );
    if (error) throw error;
    if ($("profileDisplayName")) $("profileDisplayName").textContent = name;
  } catch (error) {
    console.warn("Profile name save failed:", error.message);
  }
}
function updateHeaderAvatar() {
  const avatar = String(state.accountUser?.user_metadata?.wc_avatar || "🙂");
  const target = $("accountToggleAvatar");
  if (target) target.textContent = avatar;
}

function updateAccountStatus(message = "") {
  const user = state.accountUser;
  updateHeaderAvatar();
  const label = $("accountStatus");
  if (label) {
    const isGuest = Boolean(user?.is_anonymous);
    label.textContent = user ? (isGuest ? "ゲストとしてプレイ中（この端末のみ）" : `登録済み：${user.email || "メールアカウント"}`) : "未接続";
  }
  const note = $("accountMessage");
  if (note && message) note.textContent = message;
  const isRegistered = Boolean(user && !user.is_anonymous);
  $("accountUpgrade")?.classList.toggle("hidden", isRegistered);
  $("accountLogin")?.classList.toggle("hidden", isRegistered);
  $("accountFields")?.classList.toggle("hidden", isRegistered);
  $("accountLogout")?.classList.toggle("hidden", !isRegistered);
}

async function saveGuestAccount() {
  const message = $("accountMessage");
  const button = $("accountUpgrade");
  const email = $("accountEmail")?.value.trim() || "";
  const password = $("accountPassword")?.value || "";

  if (!email || password.length < 6) {
    message.textContent = "メールアドレスと6文字以上のパスワードを入力してください。";
    return;
  }
  if (!state.connected || !state.accountUser?.is_anonymous) {
    message.textContent = state.connected
      ? "ゲスト状態を確認できません。ページを再読み込みして、もう一度お試しください。"
      : "サーバーに接続されていません。接続状態を確認してください。";
    return;
  }

  button.disabled = true;
  message.textContent = "登録処理中... サーバーに接続しています。";
  try {
    const user = await upgradeGuestAccount(email, password);
    if (!user) throw new Error("登録結果を取得できませんでした。");
    state.accountUser = user;
    await syncProfileName(user, getPlayerName());
    updateAccountStatus(
      user.email_confirmed_at
        ? "登録が完了しました。ゲスト時のユーザーIDと戦績は引き継がれています。"
        : "登録申請を受け付けました。確認メールが届いている場合は、メール内のリンクを開いて登録を完了してください。"
    );
  } catch (error) {
    console.error("Account registration failed:", error);
    message.textContent = `登録できませんでした：${error.message || "原因不明のエラー"}`;
  } finally {
    button.disabled = false;
  }
}
async function logoutToGuest() {
  const message = $("accountMessage");
  const button = $("accountLogout");
  if (!state.connected) {
    message.textContent = "ログアウトできません：サーバーに接続されていません。ページを再読み込みしてください。";
    return;
  }
  if (!state.accountUser) {
    message.textContent = "ログアウトできません：アカウント情報を取得できていません。ページを再読み込みしてください。";
    return;
  }
  if (state.accountUser.is_anonymous) {
    updateAccountStatus("現在すでにゲストとしてプレイ中です。登録アカウントからはログアウト済みです。");
    return;
  }
  if (state.room) {
    message.textContent = "対戦中はログアウトできません。対戦を終了してから操作してください。";
    return;
  }
  message.textContent = "ログアウトボタンを確認しました。確認画面を開きます...";
  const confirmed = window.confirm("ログアウトしますか？\n登録アカウントの戦績は削除されません。再ログインすると引き続き利用できます。");
  if (!confirmed) {
    message.textContent = "ログアウトをキャンセルしました。登録アカウントでログイン中です。";
    return;
  }
  button.disabled = true;
  message.textContent = "ログアウト処理中...";
  try {
    const guest = await signOutToGuest();
    if (!guest?.is_anonymous) throw new Error("ゲストセッションへの切り替えを確認できませんでした。");
    state.accountUser = guest;
    updateAccountStatus("ログアウト成功！現在はゲストとしてプレイ中です。登録アカウントの戦績は保存されています。");
  } catch (error) {
    message.textContent = `ログアウトできませんでした：${error.message || "原因不明のエラー"}`;
  } finally {
    button.disabled = false;
  }
}

async function loginExistingAccount() {
  const email = $("accountEmail").value.trim();
  const password = $("accountPassword").value;
  if (!email || !password) {
    $("accountMessage").textContent = "メールアドレスとパスワードを入力してください。";
    return;
  }
  if (state.room) {
    $("accountMessage").textContent = "対戦中はアカウントを切り替えられません。ホームに戻ってから操作してください。";
    return;
  }
  $("accountLogin").disabled = true;
  try {
    const user = await signInWithEmail(email, password);
    state.accountUser = user;
    await syncProfileName(user);
    updateAccountStatus("ログインしました。登録アカウントのデータを利用できます。");
  } catch (error) {
    $("accountMessage").textContent = `ログインできませんでした：${error.message}`;
  } finally {
    $("accountLogin").disabled = false;
  }
}

// ==========================================
// Profile / official match history
// ==========================================
async function openProfile(options = {}) {
  showScreen(options.edit ? "profileEditScreen" : "profileScreen");
  const profileEpoch = ++state.profileEpoch;
  const metadata = state.accountUser?.user_metadata || {};
  updateHeaderAvatar();
  if ($("profileDisplayName")) $("profileDisplayName").textContent = getPlayerName();
  if ($("profileAvatarDisplay")) $("profileAvatarDisplay").textContent = metadata.wc_avatar || "🙂";
  if ($("profileBioDisplay")) $("profileBioDisplay").textContent = String(metadata.wc_bio || "");
  if ($("profileEditName")) $("profileEditName").value = getPlayerName();
  if ($("profileBio")) $("profileBio").value = String(metadata.wc_bio || "").slice(0, 80);
  setProfileAvatarChoice(metadata.wc_avatar || "🙂");
  updateProfileEditorPreview();
  if ($("profileEditNotice")) $("profileEditNotice").textContent = state.accountUser?.is_anonymous
    ? "ゲストプロフィールはこの端末のゲストアカウントに保存されます。"
    : "変更内容はアカウントに保存され、別端末にも反映されます。";
  $("profileMessage").textContent = "";
  $("profileHistory").innerHTML = '<p class="restriction-empty">読み込み中...</p>';
  try {
    const client = getSupabaseClient();
    const { data, error } = await client
      .from("wc_match_history")
      .select("record_id, record_data, played_at")
      .order("played_at", { ascending: false })
      .limit(30);
    if (error) throw error;
    if (profileEpoch !== state.profileEpoch) return;
    const records = (data || []).filter(row => row.record_data?.recordType === "official_match");
    const wins = records.filter(row => row.record_data?.result === "win").length;
    $("profileMatches").textContent = records.length;
    $("profileWins").textContent = wins;
    $("profileWinRate").textContent = records.length ? `${Math.round(wins / records.length * 100)}%` : "—";
    $("profileHistoryCount").textContent = `${records.length}件`;
    if (!records.length) {
      $("profileHistory").innerHTML = '<p class="restriction-empty">まだ公式対戦履歴はありません。対戦を最後まで遊ぶと、ここに記録されます。</p>';
      return;
    }
    $("profileHistory").innerHTML = records.map(row => {
      const r = row.record_data || {};
      const resultLabel = r.result === "win" ? "勝利" : r.result === "draw" ? "引き分け" : "敗北";
      const resultClass = r.result === "win" ? "profile-win" : r.result === "loss" ? "profile-loss" : "";
      const modeLabel = r.mode === "score" ? "SCORE" : "SURVIVAL";      const date = new Date(row.played_at).toLocaleString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
      const placement = Number(r.placement || 0);
      const words = Array.isArray(r.wordHistory) ? r.wordHistory : [];
      const wordRows = words.length
        ? [...words].reverse().map((item) => `<div class="profile-word-row"><strong>${escapeHtml(item.word || "")}</strong><span>${escapeHtml(item.playerName || "Player")}</span><b>${Number(item.points || 0)} pt</b></div>`).join("")
        : '<p class="restriction-empty">この試合の単語履歴はありません。</p>';
      return `<article class="profile-match-card"><div class="profile-match-row"><div class="profile-match-main"><strong>${modeLabel} / ${resultLabel}</strong><small>${escapeHtml(date)} ・ ${placement ? `${placement}位` : "順位不明"}</small></div><div class="profile-match-score ${resultClass}">${Number(r.score || 0)} pt</div></div><details class="profile-match-details"><summary>単語履歴を見る（${words.length}語）</summary><div class="profile-word-list">${wordRows}</div></details></article>`;
    }).join("");
  } catch (error) {
    if (profileEpoch !== state.profileEpoch) return;
    $("profileHistory").innerHTML = '<p class="restriction-empty">履歴を読み込めませんでした。</p>';
    $("profileMessage").textContent = `読み込みエラー：${error.message}`;
  }
}

function updateProfileEditorPreview() {
  const name = String($("profileEditName")?.value || "").trim();
  const bio = String($("profileBio")?.value || "").trim();
  const avatar = document.querySelector("#profileAvatarGrid .profile-avatar-option[aria-pressed='true']")?.dataset.avatar || "🙂";
  if ($("profilePreviewAvatar")) $("profilePreviewAvatar").textContent = avatar;
  if ($("profilePreviewName")) $("profilePreviewName").textContent = name || "プレイヤー名";
  if ($("profilePreviewBio")) $("profilePreviewBio").textContent = bio || "自己紹介はまだありません";
  if ($("profileNameCount")) $("profileNameCount").textContent = `${String($("profileEditName")?.value || "").length} / 16`;
  if ($("profileBioCount")) $("profileBioCount").textContent = `${String($("profileBio")?.value || "").length} / 80`;
}

function setProfileAvatarChoice(avatar) {
  const options = document.querySelectorAll("#profileAvatarGrid .profile-avatar-option");
  options.forEach(option => {
    const selected = option.dataset.avatar === avatar;
    option.setAttribute("aria-pressed", String(selected));
  });
  updateProfileEditorPreview();
}

async function saveEditableProfile() {
  const button = $("profileSave");
  const message = $("profileEditNotice");
  if (!state.connected || !state.accountUser) {
    if (message) message.textContent = "サーバーに接続してから保存してください。";
    return;
  }
  const name = String($("profileEditName")?.value || "").trim().slice(0, 16);
  const avatar = document.querySelector("#profileAvatarGrid .profile-avatar-option[aria-pressed='true']")?.dataset.avatar || "🙂";
  const bio = String($("profileBio")?.value || "").trim().slice(0, 80);
  if (!name) {
    if (message) message.textContent = "表示名を入力してください。";
    $("profileEditName")?.focus();
    return;
  }
  if (button) { button.disabled = true; button.textContent = "保存中…"; }
  if (message) message.textContent = "プロフィールを保存しています…";
  try {
    const client = getSupabaseClient();
    const { error: profileError } = await client.from("wc_profiles").upsert(
      { user_id: state.accountUser.id, display_name: name }, { onConflict: "user_id" }
    );
    if (profileError) throw profileError;
    const { data, error: metadataError } = await client.auth.updateUser({
      data: { wc_avatar: avatar, wc_bio: bio }
    });
    if (metadataError) throw metadataError;
    if (data?.user) state.accountUser = data.user;
    updateHeaderAvatar();
    if ($("player")) $("player").value = name;
    localStorage.setItem("wc_player_name", name);
    if ($("profileDisplayName")) $("profileDisplayName").textContent = name;
    if ($("profileAvatarDisplay")) $("profileAvatarDisplay").textContent = avatar;
    if ($("profileBioDisplay")) $("profileBioDisplay").textContent = bio;
    if (message) message.textContent = "プロフィールを保存しました。";
  } catch (error) {
    if (message) message.textContent = "保存できませんでした：" + (error.message || "通信エラー");
  } finally {
    if (button) { button.disabled = false; button.textContent = "変更を保存"; }
  }
}

async function openRankings() {
  showScreen("rankingsScreen");
  const epoch = ++state.profileEpoch;
  const category = $("rankingCategory")?.value || "overall";
  $("rankingsMessage").textContent = "";
  $("rankingsList").innerHTML = '<p class="restriction-empty">ランキングを読み込み中...</p>';
  $("rankingsSeason").textContent = "シーズンを確認中...";
  try {
    const client = getSupabaseClient();
    const { data: seasons, error: seasonError } = await client
      .from("wc_seasons")
      .select("season_id, title, starts_at, ends_at, is_active")
      .eq("is_active", true)
      .order("starts_at", { ascending: false })
      .limit(1);
    if (seasonError) throw seasonError;
    if (epoch !== state.profileEpoch) return;
    const season = (seasons || []).find(item =>
      new Date(item.starts_at).getTime() <= Date.now() &&
      new Date(item.ends_at).getTime() > Date.now()
    );
    if (!season) {
      $("rankingsSeason").textContent = "開催中のシーズンはありません";
      $("rankingsList").innerHTML = '<p class="restriction-empty">現在開催中のシーズンはありません。</p>';
      return;
    }
    $("rankingsSeason").textContent = season.title;
    const { data, error } = await client
      .from("wc_rankings")
      .select("user_id, category, rating, matches, wins")
      .eq("season_id", season.season_id)
      .eq("category", category)
      .order("rating", { ascending: false })
      .order("wins", { ascending: false })
      .limit(100);
    if (error) throw error;
    if (epoch !== state.profileEpoch) return;
    const rows = data || [];
    if (!rows.length) {
      $("rankingsList").innerHTML = '<p class="restriction-empty">まだランキングデータがありません。公式対戦を完了すると集計が始まります。</p>';
      return;
    }
    let lastRating = null;
    let lastRank = 0;
    $("rankingsList").innerHTML = rows.map((row, index) => {
      const rating = Number(row.rating || 0);
      if (rating !== lastRating) lastRank = index + 1;
      lastRating = rating;
      const isMe = row.user_id === state.accountUser?.id;
      const playerName = isMe ? getPlayerName() : `プレイヤー ${String(index + 1).padStart(2, "0")}`;
      let value;
      if (category === "win_rate") value = `${(rating / 100).toFixed(1)}%`;
      else if (category === "score") value = `${rating.toLocaleString("ja-JP")} pt`;
      else if (category === "win") value = `${rating.toLocaleString("ja-JP")} 勝`;
      else if (category === "rare") value = `${rating.toLocaleString("ja-JP")} 語`;
      else if (category === "streak") value = `${rating.toLocaleString("ja-JP")} 連勝`;
      else value = `${rating.toLocaleString("ja-JP")} RP`;
      return `<article class="ranking-row ${isMe ? "ranking-me" : ""}">
        <span class="ranking-place">${lastRank}</span>
        <span class="ranking-player"><strong>${escapeHtml(playerName)}${isMe ? "（あなた）" : ""}</strong><small>${Number(row.matches || 0)}試合 ・ ${Number(row.wins || 0)}勝</small></span>
        <strong class="ranking-value">${value}</strong>
      </article>`;
    }).join("");
  } catch (error) {
    if (epoch !== state.profileEpoch) return;
    $("rankingsList").innerHTML = '<p class="restriction-empty">ランキングを読み込めませんでした。</p>';
    $("rankingsMessage").textContent = `読み込みエラー：${error.message}`;
  }
}


  return {
    syncProfileName,
    saveProfileName,
    updateHeaderAvatar,
    updateAccountStatus,
    saveGuestAccount,
    logoutToGuest,
    loginExistingAccount,
    openProfile,
    updateProfileEditorPreview,
    setProfileAvatarChoice,
    saveEditableProfile,
    openRankings
  };
}
