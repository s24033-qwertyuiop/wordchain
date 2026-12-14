import { connectSupabase, getSupabaseClient, rpc } from "./supabase.js";
import { lookupDictionaryWord } from "./dictionary.js";
import "./challenge.js";

const $ = (id) => document.getElementById(id);
const screens = ["homeScreen", "lobbyScreen", "gameScreen", "resultScreen", "challengeSetupScreen", "challengeGameScreen", "challengeResultScreen"];
let room = null;
let poller = null;
let timerTicker = null;
let busy = false;
let connected = false;
let chatPoller = null;
let lastReactionId = null;
let lastChatId = null;
let usedLemmas = new Set();
const allowedReactions = ["👍", "🔥", "😂", "👏", "😮", "❤️", "😭", "🎉"];

const playerId = (() => {
  let id = localStorage.getItem("wc_player_id");
  if (!id) {
    id = "p_" + Math.random().toString(36).slice(2, 12);
    localStorage.setItem("wc_player_id", id);
  }
  return id;
})();

function showScreen(id) {
  for (const screenId of screens) $(screenId).classList.toggle("active", screenId === id);
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function setTheme(theme) {
  const selected = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = selected;
  localStorage.setItem("wc_theme", selected);
  $("lightTheme").classList.toggle("selected", selected === "light");
  $("darkTheme").classList.toggle("selected", selected === "dark");
}
function setNotice(id, text, kind = "") {
  const node = $(id);
  node.textContent = text;
  node.className = "notice" + (kind ? ` ${kind}` : "");
}
function setConnection(text, error = false) {
  $("connectionState").innerHTML = `<i></i>${escapeHtml(text)}`;
  $("connectionState").classList.toggle("error", error);
}
function playerName() { return ($("player").value.trim() || "Player").slice(0, 16); }
function players() { return room?.game_state?.players || []; }
function currentPlayer() { return players()[room?.game_state?.turnIndex]; }
function isMyTurn() { return room?.status === "playing" && currentPlayer()?.id === playerId; }
function modeName() { return room?.mode === "score" ? "SCORE MODE" : "SURVIVAL MODE"; }

function speakWord(word) {
  if (!word || word === "START" || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(word);
  utter.lang = "en-US";
  utter.rate = 0.95;
  window.speechSynthesis.speak(utter);
}

function stopLoops() {
  if (poller) clearInterval(poller);
  if (timerTicker) clearInterval(timerTicker);
  if (chatPoller) clearInterval(chatPoller);
  poller = null;
  timerTicker = null;
  chatPoller = null;
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

async function boot() {
  setTheme(localStorage.getItem("wc_theme") || "dark");
  const savedName = localStorage.getItem("wc_player_name");
  if (savedName) $("player").value = savedName;

  try {
    await connectSupabase();
    connected = true;
    $("create").disabled = false;
    $("join").disabled = false;
    setConnection("オンライン");
  } catch (error) {
    setConnection("接続エラー", true);
    $("entryMessage").textContent = `接続できませんでした：${error.message}`;
  }
}

async function createRoom() {
  if (!connected) return;
  localStorage.setItem("wc_player_name", playerName());
  $("create").disabled = true;
  try {
    const code = Array.from({ length: 6 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[Math.floor(Math.random() * 36)]).join("");
    const data = await rpc("wc_create", {
      p_id: code, p_host: playerId, p_mode: $("mode").value,
      p_seconds: Number($("limit").value), p_max: 10, p_name: playerName()
    });
    enterRoom(data);
  } catch (error) {
    $("entryMessage").textContent = `作成エラー：${error.message}`;
  } finally {
    $("create").disabled = !connected;
  }
}

async function joinRoom() {
  if (!connected) return;
  localStorage.setItem("wc_player_name", playerName());
  $("join").disabled = true;
  try {
    const code = $("roomcode").value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error("6桁のルームコードを入力してください。");
    await rpc("wc_join", { p_id: code, p_pid: playerId, p_name: playerName() });
    const data = await rpc("wc_get", { p_id: code });
    enterRoom(data);
  } catch (error) {
    $("entryMessage").textContent = `参加エラー：${error.message}`;
  } finally {
    $("join").disabled = !connected;
  }
}

function enterRoom(data) {
  room = data;
  usedLemmas = new Set(room?.game_state?.usedWords || []);
  render();
  showRoomScreen();
  stopLoops();
  poller = setInterval(refreshRoom, 1200);
  timerTicker = setInterval(renderTimer, 200);
  startChatPolling();
  $("chatToggle").classList.remove("hidden");
}

function showRoomScreen() {
  if (!room) return;
  if (room.status === "finished") showScreen("resultScreen");
  else if (room.status === "playing") showScreen("gameScreen");
  else showScreen("lobbyScreen");
}

async function refreshRoom() {
  if (!room || !connected) return;
  try {
    let fresh = await rpc("wc_get", { p_id: room.id });
    if (fresh.status === "playing" && Number(fresh.game_state?.deadline || 0) <= Date.now()) {
      fresh = await rpc("wc_timeout", { p_id: room.id });
    }
    const prevWord = room.game_state?.lastWord;
    room = fresh;
    if (room.game_state?.lastWord && room.game_state.lastWord !== prevWord) {
      usedLemmas.add(room.game_state.lastWord.toLowerCase());
    }
    render();
    showRoomScreen();
  } catch (error) {
    if (room.status === "lobby") setNotice("lobbyMessage", `同期エラー：${error.message}`, "bad");
    else setNotice("wordMessage", `同期エラー：${error.message}`, "bad");
  }
}

function playerMarkup(player, index, inGame = false) {
  const isCurrent = inGame && index === room.game_state?.turnIndex;
  const isOut = player.alive === false;
  const status = room.mode === "score"
    ? `${Number(player.score || 0)} pt`
    : (isOut ? "OUT" : isCurrent ? "TURN" : `${index + 1}番目`);
  return `<div class="player-row ${isCurrent ? "current" : ""} ${isOut ? "dead" : ""}">
    <span class="player-name">${escapeHtml(player.name)}${player.id === room.host_id ? '<span class="host-tag">HOST</span>' : ""}${player.id === playerId ? "（あなた）" : ""}</span>
    <span class="player-meta">${status}</span>
  </div>`;
}

function render() {
  if (!room) return;
  const list = players();
  $("lobbyCode").textContent = room.id;
  $("lobbyInfo").textContent = `${modeName()} / ${room.time_limit} SEC / MAX ${room.max_players}`;
  $("playerCount").textContent = `${list.length}/${room.max_players} PLAYERS`;
  $("lobbyPlayers").innerHTML = list.map((p, i) => playerMarkup(p, i)).join("");
  $("start").disabled = room.host_id !== playerId || list.length < 2 || room.status !== "lobby";
  $("start").innerHTML = room.host_id === playerId ? 'ゲーム開始 <b>→</b>' : "ホストが開始するまでお待ちください";
  setNotice("lobbyMessage", list.length < 2 ? "あと1人以上参加すると開始できます。" : room.host_id === playerId ? "準備ができたらゲームを開始してください。" : "参加者がそろいました。ホストの開始を待っています。");

  $("gameMode").textContent = modeName();
  $("turnCount").textContent = room.game_state?.turnCount || 1;
  const currentWord = room.game_state?.lastWord || "START";
  $("lastWord").textContent = currentWord;
  $("speakWordBtn")?.classList.toggle("hidden", currentWord === "START");

  $("nextHint").textContent = room.game_state?.lastWord
    ? `次の単語は「${room.game_state.lastWord.slice(-1).toUpperCase()}」から始まります。`
    : "最初の単語を入力してください。";

  // 使用済み単語の履歴チップ表示
  const usedList = room.game_state?.usedWords || [];
  if ($("multiHistory")) {
    $("multiHistory").innerHTML = usedList.length
      ? usedList.slice(-12).reverse().map(w => `<span class="word-chip">${escapeHtml(w)}</span>`).join("")
      : '<span class="restriction-empty">まだ単語はありません</span>';
  }

  $("gamePlayers").innerHTML = list.map((p, i) => playerMarkup(p, i, true)).join("");
  $("gamePlayerCount").textContent = list.length;
  $("wordArea").classList.toggle("hidden", room.status !== "playing");
  $("finishedMessage").classList.toggle("hidden", room.status !== "finished");
  if (room.status === "finished") renderResult(list);
  $("submitWord").disabled = !isMyTurn() || busy;
  $("wordInput").disabled = !isMyTurn() || busy;
  if (room.status === "playing" && !isMyTurn()) setNotice("wordMessage", `現在は${currentPlayer()?.name || "他のプレイヤー"}のターンです。`);
  else if (isMyTurn() && !busy) setNotice("wordMessage", "あなたのターンです。単語を入力してください。", "good");
  renderTimer();
}

function renderResult(list) {
  const sorted = room.mode === "survival"
    ? [...list].sort((a, b) => Number(a.alive === false) - Number(b.alive === false))
    : [...list].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const winner = sorted[0];
  $("resultSummary").textContent = room.mode === "survival"
    ? `勝者：${winner?.name || "—"}`
    : `最高得点：${winner?.name || "—"}（${winner?.score || 0} pt）`;
  $("resultPlayers").innerHTML = sorted.map((p, i) => `<div class="player-row"><span class="player-name">${i + 1}位 ${escapeHtml(p.name)}${p.id === playerId ? "（あなた）" : ""}</span><span class="player-meta">${room.mode === "score" ? `${Number(p.score || 0)} pt` : p.alive === false ? "OUT" : "WINNER"}</span></div>`).join("");
}

function renderTimer() {
  if (!room || room.status !== "playing") {
    $("timer").textContent = room?.status === "finished" ? "END" : "--";
    $("timer").classList.remove("urgent");
    return;
  }
  const left = Math.max(0, Math.ceil((Number(room.game_state.deadline) - Date.now()) / 1000));
  $("timer").textContent = left;
  $("timer").classList.toggle("urgent", left <= 5);
}

async function startGame() {
  if (!room) return;
  $("start").disabled = true;
  try {
    usedLemmas.clear();
    room = await rpc("wc_start", { p_id: room.id, p_pid: playerId });
    render();
    showScreen("gameScreen");
  } catch (error) {
    setNotice("lobbyMessage", `開始できません：${error.message}`, "bad");
  } finally {
    render();
  }
}

async function submitWord() {
  if (!isMyTurn() || busy) return;
  const word = $("wordInput").value.trim().toLowerCase();
  if (!/^[a-z]{2,}$/.test(word)) return setNotice("wordMessage", "英字2文字以上で入力してください。", "bad");
  if ((room.game_state.usedWords || []).includes(word)) return setNotice("wordMessage", "その単語はすでに使われています。", "bad");
  if (room.game_state.lastWord && word[0] !== room.game_state.lastWord.slice(-1).toLowerCase()) {
    return setNotice("wordMessage", `「${room.game_state.lastWord.slice(-1).toUpperCase()}」から始まる単語を入力してください。`, "bad");
  }
  busy = true;
  $("submitWord").disabled = true;
  setNotice("wordMessage", "辞書で単語を確認しています…");
  let finalNotice = "";
  let finalNoticeKind = "";
  let finalSourceUrl = "";
  try {
    const dictionaryEntry = await lookupDictionaryWord(word);
    if (usedLemmas.has(dictionaryEntry.lemma) && dictionaryEntry.lemma !== word) {
      throw new Error(`同じ原形（${dictionaryEntry.lemma}）の単語がすでに使われています。`);
    }
    room = await rpc("wc_word", { p_id: room.id, p_pid: playerId, p_word: word });
    usedLemmas.add(word);
    usedLemmas.add(dictionaryEntry.lemma);
    $("wordInput").value = "";
    const japanese = dictionaryEntry.japanese || "";
    finalNotice = `正解！ ${word}${japanese ? ` — ${japanese}` : " — 日本語訳なし"}`;
    finalNoticeKind = "good";
    finalSourceUrl = dictionaryEntry.sourceUrl || "";
    render();
  } catch (error) {
    finalNotice = error.message || "送信に失敗しました。";
    finalNoticeKind = "bad";
  } finally {
    busy = false;
    render();
    if (finalNotice) {
      setNotice("wordMessage", finalNotice, finalNoticeKind);
      if (finalSourceUrl && /^https:\/\//i.test(finalSourceUrl)) {
        const sourceLink = document.createElement("a");
        sourceLink.href = finalSourceUrl;
        sourceLink.target = "_blank";
        sourceLink.rel = "noopener noreferrer";
        sourceLink.textContent = " Wiktionaryの出典";
        sourceLink.className = "dictionary-source-link";
        $("wordMessage").append(sourceLink);
      }
    }
  }
}

function goHome() {
  if (room?.status === "playing" && !confirm("ゲーム中です。ホームに戻りますか？")) return;
  stopLoops();
  room = null;
  busy = false;
  usedLemmas.clear();
  $("chatToggle").classList.add("hidden");
  closeChat();
  $("entryMessage").textContent = "";
  showScreen("homeScreen");
}

async function loadChat() {
  if (!room || !connected) return;
  const client = getSupabaseClient();
  const { data, error } = await client.from("chat_messages").select("id,player_id,player_name,message,created_at").eq("room_code", room.id).order("created_at", { ascending: true }).limit(100);
  if (error) throw error;
  const feed = $("chatFeed");
  if (!data?.length) {
    feed.innerHTML = '<p class="chat-empty">メッセージはまだありません。</p>';
    return;
  }
  const newest = data[data.length - 1];
  const isDrawerOpen = $("chatDrawer").classList.contains("open");
  if (lastChatId && newest.id !== lastChatId && newest.player_id !== playerId && !isDrawerOpen) {
    $("chatUnread").classList.remove("hidden");
  }
  lastChatId = newest.id;

  feed.innerHTML = data.map(item => `<article class="chat-message ${item.player_id === playerId ? "mine" : ""}"><div class="chat-author">${escapeHtml(item.player_name || "Player")}</div><div class="chat-text">${escapeHtml(item.message)}</div><div class="chat-time">${new Date(item.created_at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}</div></article>`).join("");
  feed.scrollTop = feed.scrollHeight;
}

async function loadReactions() {
  if (!room || !connected) return;
  const client = getSupabaseClient();
  const { data, error } = await client.from("reactions").select("id,player_id,player_name,emoji,created_at").eq("room_code", room.id).order("created_at", { ascending: false }).limit(12);
  if (error) throw error;
  if (!data?.length) return;
  const newest = data[0];
  if (lastReactionId && newest.id !== lastReactionId && newest.player_id !== playerId) showReaction(newest);
  lastReactionId = newest.id;
}

function showReaction(item) {
  const node = document.createElement("div");
  node.className = "reaction-pop";
  node.textContent = `${item.emoji} ${item.player_name || "Player"}`;
  $("reactionFloats").appendChild(node);
  setTimeout(() => node.remove(), 2300);
}

function startChatPolling() {
  if (chatPoller) clearInterval(chatPoller);
  lastReactionId = null;
  lastChatId = null;
  const update = async () => {
    try { await loadChat(); await loadReactions(); }
    catch (error) { console.warn("Chat sync:", error.message); }
  };
  update();
  chatPoller = setInterval(update, 2500);
}

function openChat() {
  $("chatDrawer").classList.add("open");
  $("chatDrawer").setAttribute("aria-hidden", "false");
  $("chatUnread").classList.add("hidden");
  $("chatInput").focus();
}
function closeChat() {
  $("chatDrawer").classList.remove("open");
  $("chatDrawer").setAttribute("aria-hidden", "true");
}

async function sendChat(event) {
  event.preventDefault();
  const message = $("chatInput").value.trim();
  if (!message || !room) return;
  const client = getSupabaseClient();
  $("chatInput").disabled = true;
  try {
    const { error } = await client.from("chat_messages").insert({ room_code: room.id, player_id: playerId, player_name: playerName(), message });
    if (error) throw error;
    $("chatInput").value = "";
    await loadChat();
  } catch (error) {
    console.warn("Chat send:", error.message);
    $("chatInput").placeholder = "送信できませんでした";
  } finally { $("chatInput").disabled = false; $("chatInput").focus(); }
}

async function sendReaction(emoji) {
  if (!room || !allowedReactions.includes(emoji)) return;
  const client = getSupabaseClient();
  try {
    const { error } = await client.from("reactions").insert({ room_code: room.id, player_id: playerId, player_name: playerName(), emoji });
    if (error) throw error;
    showReaction({ emoji, player_name: playerName() });
  } catch (error) { console.warn("Reaction send:", error.message); }
}

// UI events
$("settingsToggle").addEventListener("click", () => {
  const panel = $("settingsPanel");
  const open = panel.classList.toggle("hidden") === false;
  $("settingsToggle").setAttribute("aria-expanded", String(open));
});
$("darkTheme").addEventListener("click", () => setTheme("dark"));
$("lightTheme").addEventListener("click", () => setTheme("light"));
$("create").addEventListener("click", createRoom);
$("join").addEventListener("click", joinRoom);
$("roomcode").addEventListener("input", () => { $("roomcode").value = $("roomcode").value.toUpperCase().replace(/[^A-Z0-9]/g, ""); });
$("start").addEventListener("click", startGame);
$("submitWord").addEventListener("click", submitWord);
$("wordInput").addEventListener("keydown", event => { if (event.key === "Enter") submitWord(); });
$("speakWordBtn")?.addEventListener("click", () => speakWord($("lastWord").textContent));
$("leave").addEventListener("click", goHome);
$("backHome").addEventListener("click", goHome);
$("resultHome").addEventListener("click", goHome);
$("chatToggle").addEventListener("click", openChat);
$("chatClose").addEventListener("click", closeChat);
$("chatForm").addEventListener("submit", sendChat);
$("reactionBar").addEventListener("click", event => {
  const button = event.target.closest("button[data-emoji]");
  if (button) sendReaction(button.dataset.emoji);
});
document.addEventListener("keydown", event => {
  const target = event.target;
  const typing = target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
  if (!typing && event.key.toLowerCase() === "c" && room) {
    event.preventDefault();
    $("chatDrawer").classList.contains("open") ? closeChat() : openChat();
  }
  if (!typing && event.code === "Space" && $("gameScreen").classList.contains("active") && isMyTurn()) {
    event.preventDefault(); $("wordInput").focus();
  }
  if (event.key === "Escape") closeChat();
});
$("copyCode").addEventListener("click", async () => {
  if (!room) return;
  try { await navigator.clipboard.writeText(room.id); $("copyCode").textContent = "✓"; }
  catch (_) { $("copyCode").textContent = room.id; }
});

boot();
