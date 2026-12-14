import { connectSupabase, getSupabaseClient, rpc } from "./supabase.js";
import { lookupDictionaryWord } from "./dictionary.js";
import "./challenge.js";

// ==========================================
// 1. 定数・DOMヘルパー・状態管理
// ==========================================
const $ = (id) => document.getElementById(id);

const SCREENS = [
  "homeScreen",
  "lobbyScreen",
  "gameScreen",
  "resultScreen",
  "challengeSetupScreen",
  "challengeGameScreen",
  "challengeResultScreen"
];

const ALLOWED_REACTIONS = ["👍", "🔥", "😂", "👏", "😮", "❤️", "😭", "🎉"];
const ROOM_POLL_INTERVAL_MS = 1200;
const TIMER_TICK_INTERVAL_MS = 200;
const CHAT_POLL_INTERVAL_MS = 2500;

const state = {
  connected: false,
  room: null,
  busy: false,
  usedLemmas: new Set(),
  lastChatId: null,
  lastReactionId: null,
  timers: {
    roomPoller: null,
    timerTicker: null,
    chatPoller: null
  }
};

// プレイヤー固有ID（localStorageに永続化）
const playerId = (() => {
  let id = localStorage.getItem("wc_player_id");
  if (!id) {
    id = "p_" + Math.random().toString(36).slice(2, 12);
    localStorage.setItem("wc_player_id", id);
  }
  return id;
})();

// ==========================================
// 2. ユーティリティ関数
// ==========================================
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[char]));
}

function getPlayerName() {
  const input = $("player")?.value.trim() || "";
  return (input || "Player").slice(0, 16);
}

function getPlayers() {
  return state.room?.game_state?.players || [];
}

function getCurrentPlayer() {
  const index = state.room?.game_state?.turnIndex;
  return typeof index === "number" ? getPlayers()[index] : null;
}

function isMyTurn() {
  return state.room?.status === "playing" && getCurrentPlayer()?.id === playerId;
}

function getModeLabel() {
  return state.room?.mode === "score" ? "SCORE MODE" : "SURVIVAL MODE";
}

function speakWord(word) {
  if (!word || word === "START" || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(word);
  utterance.lang = "en-US";
  utterance.rate = 0.95;
  window.speechSynthesis.speak(utterance);
}

function stopAllTimers() {
  if (state.timers.roomPoller) clearInterval(state.timers.roomPoller);
  if (state.timers.timerTicker) clearInterval(state.timers.timerTicker);
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  state.timers.roomPoller = null;
  state.timers.timerTicker = null;
  state.timers.chatPoller = null;
}

// ==========================================
// 3. 画面・UI制御
// ==========================================
function showScreen(targetId) {
  for (const id of SCREENS) {
    $(id)?.classList.toggle("active", id === targetId);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function applyTheme(theme) {
  const selected = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = selected;
  localStorage.setItem("wc_theme", selected);
  $("lightTheme")?.classList.toggle("selected", selected === "light");
  $("darkTheme")?.classList.toggle("selected", selected === "dark");
}

function setConnectionStatus(text, isError = false) {
  const el = $("connectionState");
  if (!el) return;
  el.innerHTML = `<i></i>${escapeHtml(text)}`;
  el.classList.toggle("error", isError);
}

function setNotice(elementId, text, kind = "") {
  const node = $(elementId);
  if (!node) return;
  node.textContent = text;
  node.className = "notice" + (kind ? ` ${kind}` : "");
}

function setEntryError(message = "") {
  const el = $("entryMessage");
  if (el) el.textContent = message;
}

// ==========================================
// 4. 起動・Supabase接続
// ==========================================
async function initApp() {
  applyTheme(localStorage.getItem("wc_theme") || "dark");

  const savedName = localStorage.getItem("wc_player_name");
  if (savedName && $("player")) {
    $("player").value = savedName;
  }

  bindEvents();

  try {
    setConnectionStatus("接続中...");
    await connectSupabase();
    state.connected = true;
    $("create").disabled = false;
    $("join").disabled = false;
    setConnectionStatus("オンライン");
  } catch (error) {
    state.connected = false;
    setConnectionStatus("接続エラー", true);
    setEntryError(`サーバーに接続できませんでした：${error.message}`);
  }
}

// ==========================================
// 5. ルーム作成・参加・同期
// ==========================================
function generateRoomCode() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

async function handleCreateRoom() {
  if (!state.connected) return;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");
  $("create").disabled = true;

  try {
    const code = generateRoomCode();
    const roomData = await rpc("wc_create", {
      p_id: code,
      p_host: playerId,
      p_mode: $("mode").value,
      p_seconds: Number($("limit").value),
      p_max: 10,
      p_name: name
    });
    enterRoom(roomData);
  } catch (error) {
    setEntryError(`ルーム作成エラー：${error.message}`);
  } finally {
    $("create").disabled = !state.connected;
  }
}

async function handleJoinRoom() {
  if (!state.connected) return;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");
  $("join").disabled = true;

  try {
    const code = $("roomcode").value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      throw new Error("6桁の英数字ルームコードを入力してください。");
    }
    await rpc("wc_join", {
      p_id: code,
      p_pid: playerId,
      p_name: name
    });
    const roomData = await rpc("wc_get", { p_id: code });
    enterRoom(roomData);
  } catch (error) {
    setEntryError(`参加エラー：${error.message}`);
  } finally {
    $("join").disabled = !state.connected;
  }
}

function enterRoom(roomData) {
  state.room = roomData;
  state.usedLemmas = new Set(roomData?.game_state?.usedWords || []);
  stopAllTimers();

  renderAll();
  syncScreenWithRoomStatus();

  state.timers.roomPoller = setInterval(pollRoomState, ROOM_POLL_INTERVAL_MS);
  state.timers.timerTicker = setInterval(renderCountdownTimer, TIMER_TICK_INTERVAL_MS);
  startSocialPolling();

  $("chatToggle")?.classList.remove("hidden");
}

function syncScreenWithRoomStatus() {
  if (!state.room) return;
  if (state.room.status === "finished") {
    showScreen("resultScreen");
  } else if (state.room.status === "playing") {
    showScreen("gameScreen");
  } else {
    showScreen("lobbyScreen");
  }
}

async function pollRoomState() {
  if (!state.room || !state.connected) return;
  try {
    let latest = await rpc("wc_get", { p_id: state.room.id });

    // 時間切れ判定
    const deadline = Number(latest.game_state?.deadline || 0);
    if (latest.status === "playing" && deadline > 0 && deadline <= Date.now()) {
      latest = await rpc("wc_timeout", { p_id: state.room.id });
    }

    const prevWord = state.room.game_state?.lastWord;
    state.room = latest;

    const newWord = state.room.game_state?.lastWord;
    if (newWord && newWord !== prevWord) {
      state.usedLemmas.add(newWord.toLowerCase());
    }

    renderAll();
    syncScreenWithRoomStatus();
  } catch (error) {
    const noticeTarget = state.room.status === "lobby" ? "lobbyMessage" : "wordMessage";
    setNotice(noticeTarget, `同期エラー：${error.message}`, "bad");
  }
}

// ==========================================
// 6. 画面描画（ロビー・ゲーム・リザルト）
// ==========================================
function renderPlayerRow(player, index, inGame = false) {
  const isCurrent = inGame && index === state.room.game_state?.turnIndex;
  const isOut = player.alive === false;
  const isHost = player.id === state.room.host_id;
  const isSelf = player.id === playerId;

  const metaText = state.room.mode === "score"
    ? `${Number(player.score || 0)} pt`
    : (isOut ? "OUT" : isCurrent ? "TURN" : `${index + 1}番目`);

  return `
    <div class="player-row ${isCurrent ? "current" : ""} ${isOut ? "dead" : ""}">
      <span class="player-name">
        ${escapeHtml(player.name)}
        ${isHost ? '<span class="host-tag">HOST</span>' : ""}
        ${isSelf ? "（あなた）" : ""}
      </span>
      <span class="player-meta">${metaText}</span>
    </div>
  `;
}

function renderAll() {
  if (!state.room) return;
  const room = state.room;
  const list = getPlayers();
  const isHost = room.host_id === playerId;

  // --- ロビー画面 ---
  $("lobbyCode").textContent = room.id;
  $("lobbyInfo").textContent = `${getModeLabel()} / ${room.time_limit} SEC / MAX ${room.max_players}`;
  $("playerCount").textContent = `${list.length}/${room.max_players} PLAYERS`;
  $("lobbyPlayers").innerHTML = list.map((p, i) => renderPlayerRow(p, i, false)).join("");

  $("start").disabled = !isHost || list.length < 2 || room.status !== "lobby";
  $("start").innerHTML = isHost
    ? 'ゲーム開始 <b>→</b>'
    : "ホストが開始するまでお待ちください";

  if (list.length < 2) {
    setNotice("lobbyMessage", "あと1人以上参加すると開始できます。");
  } else if (isHost) {
    setNotice("lobbyMessage", "準備ができたらゲームを開始してください。", "good");
  } else {
    setNotice("lobbyMessage", "参加者がそろいました。ホストの開始を待っています。");
  }

  // --- ゲーム画面 ---
  $("gameMode").textContent = getModeLabel();
  $("turnCount").textContent = room.game_state?.turnCount || 1;

  const lastWord = room.game_state?.lastWord || "";
  $("lastWord").textContent = lastWord || "START";

  if (lastWord) {
    const nextChar = lastWord.slice(-1).toUpperCase();
    $("nextHint").textContent = `次の単語は「${nextChar}」から始まります。`;
  } else {
    $("nextHint").textContent = "最初の単語を入力してください。";
  }

  $("gamePlayers").innerHTML = list.map((p, i) => renderPlayerRow(p, i, true)).join("");
  $("gamePlayerCount").textContent = list.length;

  $("wordArea").classList.toggle("hidden", room.status !== "playing");
  $("finishedMessage").classList.toggle("hidden", room.status !== "finished");

  const canInput = isMyTurn() && !state.busy;
  $("submitWord").disabled = !canInput;
  $("wordInput").disabled = !canInput;

  if (room.status === "playing") {
    if (!isMyTurn()) {
      const turnOwner = getCurrentPlayer()?.name || "他のプレイヤー";
      setNotice("wordMessage", `現在は ${turnOwner} のターンです。`);
    } else if (!state.busy) {
      setNotice("wordMessage", "あなたのターンです。英単語を入力してください。", "good");
    }
  }

  // --- リザルト画面 ---
  if (room.status === "finished") {
    renderResultScreen(list);
  }

  renderCountdownTimer();
}

function renderResultScreen(list) {
  const isSurvival = state.room.mode === "survival";
  const sorted = isSurvival
    ? [...list].sort((a, b) => Number(a.alive === false) - Number(b.alive === false))
    : [...list].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));

  const winner = sorted[0];
  $("resultSummary").textContent = isSurvival
    ? `勝者：${winner?.name || "—"}`
    : `最高得点：${winner?.name || "—"}（${winner?.score || 0} pt）`;

  $("resultPlayers").innerHTML = sorted.map((p, i) => {
    const badge = isSurvival
      ? (p.alive === false ? "OUT" : "WINNER")
      : `${Number(p.score || 0)} pt`;
    return `
      <div class="player-row">
        <span class="player-name">${i + 1}位 ${escapeHtml(p.name)}${p.id === playerId ? "（あなた）" : ""}</span>
        <span class="player-meta">${badge}</span>
      </div>
    `;
  }).join("");
}

function renderCountdownTimer() {
  const timerEl = $("timer");
  if (!timerEl) return;

  if (!state.room || state.room.status !== "playing") {
    timerEl.textContent = state.room?.status === "finished" ? "END" : "--";
    timerEl.classList.remove("urgent");
    return;
  }

  const deadline = Number(state.room.game_state?.deadline || 0);
  const secondsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  timerEl.textContent = secondsLeft;
  timerEl.classList.toggle("urgent", secondsLeft <= 5);
}

// ==========================================
// 7. ゲーム進行（開始・単語送信・退出）
// ==========================================
async function handleStartGame() {
  if (!state.room) return;
  $("start").disabled = true;

  try {
    state.usedLemmas.clear();
    state.room = await rpc("wc_start", {
      p_id: state.room.id,
      p_pid: playerId
    });
    renderAll();
    showScreen("gameScreen");
    if (isMyTurn()) $("wordInput")?.focus();
  } catch (error) {
    setNotice("lobbyMessage", `開始できません：${error.message}`, "bad");
  } finally {
    renderAll();
  }
}

async function handleSubmitWord() {
  if (!isMyTurn() || state.busy) return;

  const rawInput = $("wordInput").value.trim().toLowerCase();
  if (!/^[a-z]{2,}$/.test(rawInput)) {
    return setNotice("wordMessage", "英字2文字以上で入力してください。", "bad");
  }

  const usedWords = state.room.game_state?.usedWords || [];
  if (usedWords.includes(rawInput)) {
    return setNotice("wordMessage", "その単語はすでに使われています。", "bad");
  }

  const lastWord = state.room.game_state?.lastWord || "";
  if (lastWord) {
    const requiredChar = lastWord.slice(-1).toLowerCase();
    if (rawInput[0] !== requiredChar) {
      return setNotice("wordMessage", `「${requiredChar.toUpperCase()}」から始まる単語を入力してください。`, "bad");
    }
  }

  state.busy = true;
  $("submitWord").disabled = true;
  $("wordInput").disabled = true;
  setNotice("wordMessage", "辞書で単語を確認しています…");

  let resultMessage = "";
  let resultKind = "";
  let sourceUrl = "";

  try {
    // 辞書APIで実在確認と原形(lemma)・日本語訳取得
    const entry = await lookupDictionaryWord(rawInput);

    if (entry.lemma !== rawInput && state.usedLemmas.has(entry.lemma)) {
      throw new Error(`同じ原形（${entry.lemma}）の単語がすでに使われています。`);
    }

    // Supabase RPCへ送信
    state.room = await rpc("wc_word", {
      p_id: state.room.id,
      p_pid: playerId,
      p_word: rawInput
    });

    state.usedLemmas.add(rawInput);
    state.usedLemmas.add(entry.lemma);
    $("wordInput").value = "";

    const jaText = entry.japanese ? ` — ${entry.japanese}` : " — 日本語訳なし";
    resultMessage = `正解！ ${rawInput}${jaText}`;
    resultKind = "good";
    sourceUrl = entry.sourceUrl || "";
  } catch (error) {
    resultMessage = error.message || "送信に失敗しました。";
    resultKind = "bad";
  } finally {
    state.busy = false;
    renderAll();

    if (resultMessage) {
      setNotice("wordMessage", resultMessage, resultKind);
      if (sourceUrl && /^https:\/\//i.test(sourceUrl)) {
        const link = document.createElement("a");
        link.href = sourceUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = " Wiktionaryの出典";
        link.className = "dictionary-source-link";
        $("wordMessage")?.append(link);
      }
    }

    if (resultKind === "bad" && isMyTurn()) {
      $("wordInput")?.focus();
    }
  }
}

function handleLeaveRoom() {
  if (state.room?.status === "playing") {
    if (!confirm("ゲーム中です。ホームに戻りますか？")) return;
  }
  stopAllTimers();
  state.room = null;
  state.busy = false;
  state.usedLemmas.clear();
  $("chatToggle")?.classList.add("hidden");
  closeChatDrawer();
  setEntryError("");
  showScreen("homeScreen");
}

// ==========================================
// 8. チャット & リアクション機能
// ==========================================
function startSocialPolling() {
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  state.lastChatId = null;
  state.lastReactionId = null;

  const syncSocial = async () => {
    try {
      await Promise.all([fetchChatMessages(), fetchReactions()]);
    } catch (error) {
      console.warn("Social sync warning:", error.message);
    }
  };

  syncSocial();
  state.timers.chatPoller = setInterval(syncSocial, CHAT_POLL_INTERVAL_MS);
}

async function fetchChatMessages() {
  if (!state.room || !state.connected) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("chat_messages")
    .select("id,player_id,player_name,message,created_at")
    .eq("room_code", state.room.id)
    .order("created_at", { ascending: true })
    .limit(100);

  if (error) throw error;

  const feed = $("chatFeed");
  if (!data?.length) {
    feed.innerHTML = '<p class="chat-empty">メッセージはまだありません。</p>';
    return;
  }

  const newest = data[data.length - 1];
  const drawerOpen = $("chatDrawer").classList.contains("open");
  if (state.lastChatId && newest.id !== state.lastChatId && newest.player_id !== playerId && !drawerOpen) {
    $("chatUnread")?.classList.remove("hidden");
  }
  state.lastChatId = newest.id;

  feed.innerHTML = data.map((item) => {
    const timeStr = new Date(item.created_at).toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit"
    });
    return `
      <article class="chat-message ${item.player_id === playerId ? "mine" : ""}">
        <div class="chat-author">${escapeHtml(item.player_name || "Player")}</div>
        <div class="chat-text">${escapeHtml(item.message)}</div>
        <div class="chat-time">${timeStr}</div>
      </article>
    `;
  }).join("");

  feed.scrollTop = feed.scrollHeight;
}

async function fetchReactions() {
  if (!state.room || !state.connected) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("reactions")
    .select("id,player_id,player_name,emoji,created_at")
    .eq("room_code", state.room.id)
    .order("created_at", { ascending: false })
    .limit(12);

  if (error) throw error;
  if (!data?.length) return;

  const newest = data[0];
  if (state.lastReactionId && newest.id !== state.lastReactionId && newest.player_id !== playerId) {
    spawnReactionPopup(newest);
  }
  state.lastReactionId = newest.id;
}

function spawnReactionPopup(item) {
  const node = document.createElement("div");
  node.className = "reaction-pop";
  node.textContent = `${item.emoji} ${item.player_name || "Player"}`;
  $("reactionFloats")?.appendChild(node);
  setTimeout(() => node.remove(), 2300);
}

function openChatDrawer() {
  $("chatDrawer")?.classList.add("open");
  $("chatDrawer")?.setAttribute("aria-hidden", "false");
  $("chatUnread")?.classList.add("hidden");
  $("chatInput")?.focus();
}

function closeChatDrawer() {
  $("chatDrawer")?.classList.remove("open");
  $("chatDrawer")?.setAttribute("aria-hidden", "true");
}

async function handleSendChat(event) {
  event.preventDefault();
  const text = $("chatInput").value.trim();
  if (!text || !state.room || !state.connected) return;

  const client = getSupabaseClient();
  $("chatInput").disabled = true;

  try {
    const { error } = await client.from("chat_messages").insert({
      room_code: state.room.id,
      player_id: playerId,
      player_name: getPlayerName(),
      message: text
    });
    if (error) throw error;
    $("chatInput").value = "";
    await fetchChatMessages();
  } catch (error) {
    console.warn("Chat send error:", error.message);
    $("chatInput").placeholder = "送信できませんでした";
  } finally {
    $("chatInput").disabled = false;
    $("chatInput").focus();
  }
}

async function handleSendReaction(emoji) {
  if (!state.room || !state.connected || !ALLOWED_REACTIONS.includes(emoji)) return;

  const client = getSupabaseClient();
  try {
    const { error } = await client.from("reactions").insert({
      room_code: state.room.id,
      player_id: playerId,
      player_name: getPlayerName(),
      emoji
    });
    if (error) throw error;
    spawnReactionPopup({ emoji, player_name: getPlayerName() });
  } catch (error) {
    console.warn("Reaction send error:", error.message);
  }
}

// ==========================================
// 9. イベントリスナー登録
// ==========================================
function bindEvents() {
  // 設定・テーマ
  $("settingsToggle")?.addEventListener("click", () => {
    const panel = $("settingsPanel");
    const isOpen = panel.classList.toggle("hidden") === false;
    $("settingsToggle").setAttribute("aria-expanded", String(isOpen));
  });
  $("darkTheme")?.addEventListener("click", () => applyTheme("dark"));
  $("lightTheme")?.addEventListener("click", () => applyTheme("light"));

  // ルーム作成・参加
  $("create")?.addEventListener("click", handleCreateRoom);
  $("join")?.addEventListener("click", handleJoinRoom);
  $("roomcode")?.addEventListener("input", () => {
    $("roomcode").value = $("roomcode").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  });
  $("roomcode")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleJoinRoom();
  });

  // ロビー・ゲーム・リザルト操作
  $("start")?.addEventListener("click", handleStartGame);
  $("submitWord")?.addEventListener("click", handleSubmitWord);
  $("wordInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleSubmitWord();
  });
  $("lastWord")?.addEventListener("click", () => {
    speakWord($("lastWord").textContent);
  });
  $("leave")?.addEventListener("click", handleLeaveRoom);
  $("backHome")?.addEventListener("click", handleLeaveRoom);
  $("resultHome")?.addEventListener("click", handleLeaveRoom);

  // ルームコードコピー
  $("copyCode")?.addEventListener("click", async () => {
    if (!state.room) return;
    try {
      await navigator.clipboard.writeText(state.room.id);
      $("copyCode").textContent = "✓";
      setTimeout(() => { if ($("copyCode")) $("copyCode").textContent = "▢"; }, 1500);
    } catch (_) {
      $("copyCode").textContent = state.room.id;
    }
  });

  // チャット・リアクション
  $("chatToggle")?.addEventListener("click", openChatDrawer);
  $("chatClose")?.addEventListener("click", closeChatDrawer);
  $("chatForm")?.addEventListener("submit", handleSendChat);
  $("reactionBar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-emoji]");
    if (btn) handleSendReaction(btn.dataset.emoji);
  });

  // キーボードショートカット
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const isTyping = target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

    if (!isTyping && e.key.toLowerCase() === "c" && state.room) {
      e.preventDefault();
      $("chatDrawer").classList.contains("open") ? closeChatDrawer() : openChatDrawer();
    }
    if (!isTyping && e.code === "Space" && $("gameScreen").classList.contains("active") && isMyTurn()) {
      e.preventDefault();
      $("wordInput")?.focus();
    }
    if (e.key === "Escape") {
      closeChatDrawer();
    }
  });
}

// アプリ起動
initApp();
