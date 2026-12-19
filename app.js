import { connectSupabase, getSupabaseClient, getAuthUser, upgradeGuestAccount, signInWithEmail, signOutToGuest, rpc } from "./supabase.js";
import { lookupDictionaryWord, lookupJapaneseMeaning } from "./dictionary.js";
import "./challenge.js";

// ==========================================
// 1. 定数・DOMヘルパー・状態管理
// ==========================================
const $ = (id) => document.getElementById(id);

const SCREENS = [
  "homeScreen",
  "onlineSetupScreen",
  "profileScreen",
  "rankingsScreen",
  "lobbyScreen",
  "gameScreen",
  "resultScreen",
  "challengeSetupScreen",
  "challengeGameScreen",
  "challengeResultScreen"
];

const ALLOWED_REACTIONS = ["👍", "🔥", "😂", "👏", "😮", "❤️", "😭", "🎉"];
const TIMER_TICK_INTERVAL_MS = 200;
const NORMAL_ROOM_POLL_INTERVAL_MS = 1200;
const URGENT_ROOM_POLL_INTERVAL_MS = 350;
const CHAT_POLL_INTERVAL_MS = 2500;

const state = {
  connected: false,
  syncFailures: 0,
  accountUser: null,
  room: null,
  busy: false,
  roomActionInFlight: false,
  startInFlight: false,
  customRulesDraft: null,
  chatSending: false,
  reactionSending: false,
  usedLemmas: new Set(),
  lastChatId: null,
  lastMarkedChatId: null,
  lastReactionId: null,
  chatReadBy: [],
  chatUnreadCount: 0,
  presenceChannel: null,
  onlinePlayerIds: new Set(),
  presenceStatus: "unknown",
  lastPresenceSyncAt: 0,
  socialEpoch: 0,
  profileEpoch: 0,
  meaningWord: "",
  meaningVisible: false,
  specialChallengeTurnKey: null,
  specialChallengeStep: "type",
  specialChallengeType: "",
  specialChallengeValue: "",
  specialChallengeSending: false,
  lastRenderedWord: null,
  timers: {
    roomPoller: null,
    timerTicker: null,
    chatPoller: null,
    roomPollMode: "normal",
    turnNotice: null,
    turnEffect: null,
    successEffect: null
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

const SPECIAL_POS_LABELS = { noun: "名詞", verb: "動詞", adjective: "形容詞", adverb: "副詞" };
function specialChallengeIsSelecting() {
  return state.room?.game_state?.customRules?.style === "special_challenge"
    && state.room?.game_state?.specialChallenge?.phase === "selecting";
}
function specialChallengeDescription(challenge) {
  if (!challenge) return "";
  if (challenge.type === "letter") return "アルファベット「" + String(challenge.value).toUpperCase() + "」を使わずに答えてください。";
  if (challenge.type === "pos") return "「" + (SPECIAL_POS_LABELS[challenge.value] || challenge.value) + "」以外の品詞で答えてください。";
  if (challenge.type === "length") { const [direction, count] = String(challenge.value).split(":"); return direction === "under" ? `${count}文字未満の単語は禁止です。` : `${count}文字を超える単語は禁止です。`; }
  return "今回の制限はありません。";
}
function specialChallengeTitle(challenge) {
  if (!challenge) return "制限なし";
  if (challenge.type === "letter") return String(challenge.value).toUpperCase() + " 禁止";
  if (challenge.type === "pos") return (SPECIAL_POS_LABELS[challenge.value] || challenge.value) + " 禁止";
  if (challenge.type === "length") { const [direction, count] = String(challenge.value).split(":"); return direction === "under" ? `${count}文字未満禁止` : `${count}文字超過禁止`; }
  return "制限なし";
}
function renderSpecialChallengeController(room, currentPlayer) {
  const controller = $("specialChallengeController");
  if (!controller) return;
  const challenge = room.game_state?.specialChallenge || {};
  const selecting = room.status === "playing" && room.game_state?.customRules?.style === "special_challenge" && challenge.phase === "selecting";
  const candidates = Array.isArray(challenge.candidates) ? challenge.candidates : [];
  const isCandidate = selecting && candidates.includes(playerId);
  const isAnswerer = selecting && currentPlayer?.id === playerId;
  const visible = isCandidate || isAnswerer;
  controller.classList.toggle("hidden", !visible);
  $("gameScreen")?.classList.toggle("special-challenge-focus", visible);
  if (!visible) return;
  const turnKey = String(room.game_state?.turnCount || 1);
  if (state.specialChallengeTurnKey !== turnKey) {
    state.specialChallengeTurnKey = turnKey;
    state.specialChallengeStep = "type";
    state.specialChallengeType = "";
    state.specialChallengeValue = "";
  }
  const mine = (challenge.submissions || []).some(item => item.playerId === playerId);
  $("specialChallengePickArea").classList.toggle("hidden", !isCandidate || mine);
  $("specialChallengeWaitArea").classList.toggle("hidden", isCandidate && !mine);
  $("specialChallengeWaitTitle").textContent = isAnswerer ? "制限が決まるまで待機してください" : "提出しました。ほかの担当者を待っています";
  $("specialChallengePreviousWord").textContent = room.game_state?.lastWord || "START";
  const left = Math.max(0, Math.ceil((Number(challenge.deadline || 0) - Date.now()) / 1000));
  $("specialChallengeSelectionTimer").textContent = left + "s";
  $("specialChallengeCandidateCount").textContent = (challenge.submissions || []).length + "/" + candidates.length + " 提出";
  $("specialChallengeTypeStep").classList.toggle("hidden", state.specialChallengeStep !== "type");
  $("specialChallengeDetailStep").classList.toggle("hidden", state.specialChallengeStep !== "detail");
  $("specialChallengeLetterPanel").classList.toggle("hidden", state.specialChallengeType !== "letter");
  $("specialChallengePosPanel").classList.toggle("hidden", state.specialChallengeType !== "pos");
  $("specialChallengeLengthPanel").classList.toggle("hidden", state.specialChallengeType !== "length");
  $("specialChallengeSubmit").disabled = !state.specialChallengeValue || state.specialChallengeSending;
  $("specialChallengeSubmit").textContent = state.specialChallengeSending ? "送信中…" : "この制限を提出する";
  $("specialChallengeLetterGrid")?.querySelectorAll("button").forEach(node => node.classList.toggle("selected", node.dataset.letter === state.specialChallengeValue));
  $("specialChallengePosGrid")?.querySelectorAll("button").forEach(node => node.classList.toggle("selected", node.dataset.pos === state.specialChallengeValue));
  $("specialChallengeLengthGrid")?.querySelectorAll("button").forEach(node => node.classList.toggle("selected", node.dataset.length === state.specialChallengeValue));
}
async function submitSpecialChallenge() {
  if (!state.room || !specialChallengeIsSelecting() || state.specialChallengeSending || !state.specialChallengeType || !state.specialChallengeValue) return;
  const roomCode = state.room.id;
  const epoch = state.socialEpoch;
  state.specialChallengeSending = true;
  renderAll();
  try {
    await rpc("wc2_sc_submit", { p_id: roomCode, p_pid: playerId, p_type: state.specialChallengeType, p_value: state.specialChallengeValue });
    if (!state.room || state.room.id !== roomCode || state.socialEpoch !== epoch) return;
    await pollRoomState();
  } catch (error) {
    setNotice("specialChallengeNotice", error.message || "制限を提出できませんでした。", "bad");
  } finally {
    if (state.socialEpoch === epoch) {
      state.specialChallengeSending = false;
      renderAll();
    }
  }
}

function getCustomRulesDraft() {
  const style = document.querySelector('input[name="playStyle"]:checked')?.value || "classic";
  const minLength = Number($("minWordLength")?.value || 2);
  const maxLength = Number($("maxWordLength")?.value || 0);
  const forbiddenLetters = [...new Set(String($("forbiddenLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join("");
  const requiredLetters = [...new Set(String($("requiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join("");
  const requiredMode = $("requiredMode")?.value || "any";
  const difficulty = $("wordDifficulty")?.value || "any";
  return {
    version: 2, style, min_length: style === "long_word" ? Math.max(6, minLength) : minLength,
    max_length: maxLength, forbidden_letters: forbiddenLetters,
    required_letters: requiredLetters, required_mode: requiredMode,
    required_letter: requiredLetters.length === 1 ? requiredLetters : "",
    difficulty
  };
}

function showPlayStyleDetail(style) {
  const picker = $("stylePickerView");
  const detail = $("styleDetailView");
  const panel = $("styleRulePanel");
  const selected = style || document.querySelector('input[name="playStyle"]:checked')?.value || "classic";
  const info = {
    classic: ["CLASSIC", "余計な特殊ルールなし。英単語の知識と判断力で勝負する標準スタイル。"],
    speed: ["SPEED", "短い制限時間でテンポよく回答。判断の速さが勝負を分けるスタイル。"],
    long_word: ["LONG WORD", "長い英単語を狙って高得点を目指すスタイル。最低文字数は6文字以上に設定されます。"],
    restriction: ["RESTRICTION", "使用できない文字などの制約を意識しながら単語をつなぐスタイル。"],
    alphabet: ["ALPHABET", "指定されたアルファベットを意識して単語をつなぐスタイル。"],
    special_challenge: ["SPECIAL CHALLENGE", "回答者以外のプレイヤーが制限を決める参加型スタイル。"]
  };
  const [title, description] = info[selected] || info.classic;
  if ($("styleDetailTitle")) $("styleDetailTitle").textContent = title;
  if ($("styleDetailDescription")) $("styleDetailDescription").textContent = description;
  if (picker) picker.hidden = false;
  if (detail) detail.hidden = true;
  if (panel) panel.hidden = true;
  if (picker) picker.hidden = false;
  if (detail) detail.hidden = false;
  if (panel) panel.hidden = false;
  const card = document.querySelector('.style-choice[data-style="' + selected + '"]');
  document.querySelectorAll(".style-choice").forEach(node => node.classList.toggle("style-choice-active", node === card));
}

function renderCustomRulesHint() {
  const rules = getCustomRulesDraft();
  if (rules.style === "special_challenge") {
    const hint = $("customRulesHint");
    if (hint) hint.textContent = "SPECIAL CHALLENGE：回答者以外の担当者が5秒以内に制限を決定。抽選後に回答スタート！";
    return;
  }
  const parts = [];
  if (rules.min_length > 2) parts.push(`最低${rules.min_length}文字`);
  if (rules.max_length > 0) parts.push(`最高${rules.max_length}文字`);
  if (rules.forbidden_letters) parts.push(`禁止文字：${rules.forbidden_letters.toUpperCase()}`);
  if (rules.required_letters) parts.push(`必須文字：${rules.required_letters.toUpperCase()}（${rules.required_mode === "all" ? "すべて" : "いずれか"}）`);
  if (rules.difficulty === "common") parts.push("一般的な単語のみ");
  const hint = $("customRulesHint");
  if (hint) hint.textContent = parts.length ? parts.join(" ／ ") : "制限なし。プレイスタイルのプリセットも組み合わせて設定できます。";
}

function getLobbyRulesDraft() {
  const style = $("lobbyPlayStyle")?.value || "classic";
  return {
    version: 1,
    style,
    min_length: style === "long_word" ? Math.max(6, Number($("lobbyMinLength")?.value || 2)) : Number($("lobbyMinLength")?.value || 2),
    max_length: Number($("lobbyMaxLength")?.value || 0),
    forbidden_letters: [...new Set(String($("lobbyForbidden")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join(""),
    required_letters: [...new Set(String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join(""),
    required_mode: $("lobbyRequiredMode")?.value || "any",
    required_letter: String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, "").length === 1 ? String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, "") : "",
    difficulty: $("lobbyDifficulty")?.value || "any"
  };
}

function fillLobbyRules(rules = {}) {
  $("lobbyPlayStyle").value = rules.style || "classic";
  $("lobbyMinLength").value = String(rules.min_length || 2);
  $("lobbyMaxLength").value = String(rules.max_length || 0);
  $("lobbyForbidden").value = rules.forbidden_letters || "";
  $("lobbyRequiredLetters").value = rules.required_letters || rules.required_letter || "";
  $("lobbyRequiredMode").value = rules.required_mode || "any";
  $("lobbyDifficulty").value = rules.difficulty || "any";
}

async function saveLobbyRules() {
  if (!state.room || state.room.status !== "lobby" || state.room.host_id !== playerId) return;
  const button = $("saveLobbyRules");
  button.disabled = true;
  $("lobbyRulesNotice").textContent = "設定を同期しています…";
  try {
    await rpc("wc2_set_rules", {
      p_id: state.room.id,
      p_pid: playerId,
      p_rules: getLobbyRulesDraft()
    });
    const updated = await rpc("wc2_get", { p_id: state.room.id });
    state.room = updated;
    renderAll();
    $("lobbyRulesNotice").textContent = "設定を全員に反映しました。";
  } catch (error) {
    $("lobbyRulesNotice").textContent = error.message || "設定を保存できませんでした。";
  } finally {
    button.disabled = false;
  }
}

function describeRoomRules(rules = {}) {
  const styleNames = { classic: "CLASSIC", speed: "SPEED", long_word: "LONG WORD", restriction: "RESTRICTION", alphabet: "ALPHABET", special_challenge: "SPECIAL CHALLENGE" };
  const parts = [styleNames[rules.style] || "CLASSIC", `最低${Number(rules.min_length || 2)}文字`];
  if (Number(rules.max_length || 0) > 0) parts.push(`最高${rules.max_length}文字`);
  if (rules.forbidden_letters) parts.push(`禁止：${String(rules.forbidden_letters).toUpperCase()}`);
  if (rules.required_letters || rules.required_letter) parts.push(`必須：${String(rules.required_letters || rules.required_letter).toUpperCase()}（${rules.required_mode === "all" ? "すべて" : "いずれか"}）`);
  if (rules.difficulty === "common") parts.push("一般的な単語のみ");
  return parts.join(" / ");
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
  stopRoomPresence();
  if (state.timers.roomPoller) clearInterval(state.timers.roomPoller);
  if (state.timers.timerTicker) clearInterval(state.timers.timerTicker);
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  if (state.timers.turnNotice) clearTimeout(state.timers.turnNotice);
  if (state.timers.turnEffect) clearTimeout(state.timers.turnEffect);
  if (state.timers.successEffect) clearTimeout(state.timers.successEffect);
  state.timers.turnNotice = null;
  state.timers.turnEffect = null;
  state.timers.successEffect = null;
  $("turnStatus")?.classList.remove("turn-changed");
  document.querySelector(".play-card")?.classList.remove("word-accepted");
  $("turnNotification")?.classList.remove("visible");
  state.timers.roomPoller = null;
  state.timers.timerTicker = null;
  state.timers.chatPoller = null;
  state.timers.roomPollMode = "normal";
}

// ==========================================
// 3. 画面・UI制御
// ==========================================
const SCREEN_ROUTES = {
  homeScreen: "home",
  onlineSetupScreen: "online",
  profileScreen: "profile",
  rankingsScreen: "rankings",
  lobbyScreen: "lobby",
  gameScreen: "game",
  resultScreen: "result",
  challengeSetupScreen: "challenge",
  challengeGameScreen: "challenge-play",
  challengeResultScreen: "challenge-result"
};
const ROUTE_SCREENS = Object.fromEntries(Object.entries(SCREEN_ROUTES).map(([screen, route]) => [route, screen]));

function routeUrl(screenId) {
  const route = SCREEN_ROUTES[screenId] || "home";
  return `${location.pathname}${location.search}#${route}`;
}
function showScreen(targetId, options = {}) {
  const targetAlreadyActive = $(targetId)?.classList.contains("active");
  if (targetId !== "profileScreen" && !targetAlreadyActive) state.profileEpoch += 1;
  for (const id of SCREENS) {
    $(id)?.classList.toggle("active", id === targetId);
  }
  const route = SCREEN_ROUTES[targetId];
  if (route && options.updateHistory !== false && location.hash !== `#${route}`) {
    const method = options.replaceHistory ? "replaceState" : "pushState";
    history[method]({ wcScreen: targetId }, "", routeUrl(targetId));
  }
  // 同じ画面の再同期ではスクロール位置を維持する。画面遷移時だけ先頭へ戻す。
  if (!targetAlreadyActive) {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    window.scrollTo({ top: 0, behavior: (reduceMotion || window.matchMedia?.("(pointer: coarse)").matches) ? "auto" : "smooth" });
  }
}
function restoreScreenFromUrl() {
  const hashRoute = decodeURIComponent(location.hash.replace(/^#/, "")).toLowerCase();
  const pathRoute = location.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase();
  const targetId = ROUTE_SCREENS[hashRoute] || ROUTE_SCREENS[pathRoute] || "homeScreen";
  if (targetId === "homeScreen" && state.room) {
    handleLeaveRoom();
    if (state.room) {
      const current = SCREENS.find(id => $(id)?.classList.contains("active")) || "gameScreen";
      history.pushState({ wcScreen: current }, "", routeUrl(current));
    }
    return;
  }
  showScreen(targetId, { updateHistory: false });
  window.dispatchEvent(new CustomEvent("wc-screen-restore", { detail: { screenId: targetId } }));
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
  updateChatComposer();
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

function handleNetworkOffline() {
  document.body.classList.add("network-offline");
  setConnectionStatus("オフライン", true);
  if (state.room) {
    const target = state.room.status === "lobby" ? "lobbyMessage" : "wordMessage";
    setNotice(target, "インターネット接続が切れています。再接続を待っています…", "bad");
  }
}

async function handleNetworkOnline() {
  if (!state.connected) return;
  document.body.classList.remove("network-offline");
  setConnectionStatus("再接続中…");
  if (state.room) {
    startRoomPresence();
    await pollRoomState();
    if (state.room) startSocialPolling();
  } else {
    setConnectionStatus("オンライン");
  }
}

// ==========================================
// 4. 起動・Supabase接続
// ==========================================
async function initApp() {
  applyTheme(localStorage.getItem("wc_theme") || "light");

  const savedName = localStorage.getItem("wc_player_name");
  if (savedName && $("player")) {
    $("player").value = savedName;
  }

  bindEvents();

  try {
    setConnectionStatus("接続中...");
    await connectSupabase();
    state.accountUser = await getAuthUser();
    state.connected = true;
    // 認証が完了した時点で接続表示を更新し、プロフィールDBの応答待ちで
    // ホーム画面全体が「接続中」のまま固まらないようにする。
    $("create").disabled = false;
    $("join").disabled = false;
    document.body.classList.remove("network-offline");
    setConnectionStatus("オンライン");
    updateAccountStatus();
    try {
      await Promise.race([
        syncProfileName(state.accountUser),
        new Promise((_, reject) => setTimeout(() => reject(new Error("プロフィール同期タイムアウト")), 5000))
      ]);
    } catch (profileError) {
      console.warn("Profile sync skipped:", profileError.message);
    }
    await restoreRoomSession();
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

function normalizeRoomCode(value) {
  return Array.from(String(value || "").normalize("NFC").toUpperCase()
    .replace(/[^A-Z0-9０-９\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〆ヵヶ]/gu, ""))
    .slice(0, 30).join("");
}

function isValidRoomCode(code) {
  const length = Array.from(code).length;
  return length >= 4 && length <= 30 &&
    /^[A-Z0-9０-９\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〆ヵヶ]+$/u.test(code);
}

async function handleCreateRoom() {
  if (!state.connected || state.roomActionInFlight || state.room) return;
  state.roomActionInFlight = true;
  $("create").disabled = true;
  $("join").disabled = true;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");

  try {
    const code = normalizeRoomCode($("createRoomCode").value);
    if (!isValidRoomCode(code)) {
      throw new Error("ルームコードは、ひらがな・カタカナ・漢字・英字・数字を使って4〜30文字で設定してください（記号・空白は使えません）。");
    }
    $("createRoomCode").value = code;
    const roomData = await rpc("wc2_create", {
      p_id: code,
      p_pid: playerId,
      p_mode: $("mode").value,
      p_seconds: Number($("limit").value),
      p_max: 10,
      p_name: name
    });
    const customRules = getCustomRulesDraft();
    await rpc("wc2_set_rules", { p_id: code, p_pid: playerId, p_rules: customRules });
    const configuredRoom = await rpc("wc2_get", { p_id: code });
    enterRoom(configuredRoom);
  } catch (error) {
    setEntryError(`ルーム作成エラー：${error.message}`);
  } finally {
    state.roomActionInFlight = false;
    $("create").disabled = !state.connected || Boolean(state.room);
    $("join").disabled = !state.connected || Boolean(state.room);
  }
}

async function handleJoinRoom() {
  if (!state.connected || state.roomActionInFlight || state.room) return;
  state.roomActionInFlight = true;
  $("create").disabled = true;
  $("join").disabled = true;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");

  try {
    const code = normalizeRoomCode($("roomcode").value);
    if (!isValidRoomCode(code)) {
      throw new Error("ルームコードは4〜30文字で入力してください（ひらがな・カタカナ・漢字・英字・数字）。");
    }
    $("roomcode").value = code;
    await rpc("wc2_join", {
      p_id: code,
      p_pid: playerId,
      p_name: name
    });
    const roomData = await rpc("wc2_get", { p_id: code });
    enterRoom(roomData);
  } catch (error) {
    setEntryError(`参加エラー：${error.message}`);
  } finally {
    state.roomActionInFlight = false;
    $("create").disabled = !state.connected || Boolean(state.room);
    $("join").disabled = !state.connected || Boolean(state.room);
  }
}

async function restoreRoomSession() {
  const savedRoomCode = localStorage.getItem("wc_active_room");
  if (!savedRoomCode || !state.connected) return;
  try {
    const roomData = await rpc("wc2_get", { p_id: savedRoomCode });
    enterRoom(roomData);
    setEntryError("前回のオンライン対戦ルームに再接続しました。");
  } catch (error) {
    localStorage.removeItem("wc_active_room");
  }
}

function enterRoom(roomData) {
  state.socialEpoch += 1;
  state.room = roomData;
  state.specialChallengeTurnKey = null;
  state.specialChallengeStep = "type";
  state.specialChallengeType = "";
  state.specialChallengeValue = "";
  state.specialChallengeSending = false;
  state.chatSending = false;
  state.reactionSending = false;
  $("chatInput").disabled = false;
  $("chatForm")?.removeAttribute("aria-busy");
  const chatSendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (chatSendButton) chatSendButton.disabled = false;
  $("reactionBar")?.removeAttribute("aria-busy");
  $("reactionBar")?.querySelectorAll("button").forEach(button => { button.disabled = false; });
  $("wordArea")?.removeAttribute("aria-busy");
  // 新しいルームではプレイヤー一覧を初期表示に戻す。
  $("gamePlayersCard")?.classList.remove("hidden");
  $("gameLayout")?.classList.remove("players-collapsed");
  $("togglePlayers")?.setAttribute("aria-pressed", "true");
  if ($("togglePlayers")) $("togglePlayers").textContent = "プレイヤーを隠す (P)";
  $("create").disabled = true;
  $("join").disabled = true;
  state.pollInFlight = false;
  localStorage.setItem("wc_active_room", roomData.id);
  state.usedLemmas = new Set(roomData?.game_state?.usedWords || []);
  stopAllTimers();

  renderAll();
  syncScreenWithRoomStatus();

  if (roomData.status !== "finished") {
    startRoomPresence();
    state.timers.roomPoller = setInterval(pollRoomState, NORMAL_ROOM_POLL_INTERVAL_MS);
    state.timers.timerTicker = setInterval(renderCountdownTimer, TIMER_TICK_INTERVAL_MS);
    startSocialPolling();
  }

  $("chatToggle")?.classList.toggle("hidden", roomData.status === "finished");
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
  // 遅い通信によるポーリングの重複と、退出後の古い応答による画面復帰を防ぐ。
  if (!state.room || !state.connected || state.pollInFlight) return;
  const roomCode = state.room.id;
  const pollEpoch = state.socialEpoch;
  state.pollInFlight = true;
  try {
    let latest = await rpc("wc2_get", { p_id: roomCode });
    // 同じルームコードへ再接続した場合も、前の通信応答を採用しない。
    if (!state.room || state.room.id !== roomCode || state.socialEpoch !== pollEpoch) return;

    // 時間切れ判定
    const deadline = Number(latest.game_state?.deadline || 0);
    const matchDeadline = Number(latest.game_state?.matchDeadline || 0);
    const selectingChallenge = latest.game_state?.customRules?.style === "special_challenge"
      && latest.game_state?.specialChallenge?.phase === "selecting";
    const turnExpired = !selectingChallenge && deadline > 0 && deadline <= Date.now();
    const matchExpired = latest.mode === "score" && matchDeadline > 0 && matchDeadline <= Date.now();
    if (latest.status === "playing" && (turnExpired || matchExpired)) {
      latest = await rpc("wc2_timeout", { p_id: roomCode });
      if (!state.room || state.room.id !== roomCode || state.socialEpoch !== pollEpoch) return;
    }

    const recoveredFromSyncError = state.syncFailures > 0;
    state.syncFailures = 0;
    if (recoveredFromSyncError && state.timers.roomPoller && state.room?.status !== "finished") {
      clearInterval(state.timers.roomPoller);
      state.timers.roomPollMode = "normal";
      state.timers.roomPoller = setInterval(pollRoomState, NORMAL_ROOM_POLL_INTERVAL_MS);
    }
    setConnectionStatus("オンライン");
    const prevWord = state.room.game_state?.lastWord;
    const previousTurnPlayer = getCurrentPlayer()?.id;
    state.room = latest;

    const newWord = state.room.game_state?.lastWord;
    if (newWord && newWord !== prevWord) {
      state.usedLemmas.add(newWord.toLowerCase());
      triggerWordAcceptedEffect();
    }

    renderAll();
    syncScreenWithRoomStatus();
    const nextTurnPlayer = getCurrentPlayer()?.id;
    if (state.room.status === "playing" && nextTurnPlayer !== previousTurnPlayer) triggerTurnChangeEffect();
    if (state.room.status === "playing" && nextTurnPlayer === playerId && previousTurnPlayer !== playerId) {
      $("wordInput")?.focus({ preventScroll: true });
      const toast = $("turnNotification");
      if (toast) {
        toast.classList.remove("visible");
        void toast.offsetWidth;
        toast.classList.add("visible");
        clearTimeout(state.timers.turnNotice);
        state.timers.turnNotice = window.setTimeout(() => toast.classList.remove("visible"), 2600);
      }
    }
    if (state.room.status === "finished") {
      stopAllTimers();
      $("chatToggle")?.classList.add("hidden");
    }
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === pollEpoch) {
      state.syncFailures += 1;
      if (state.timers.roomPoller && navigator.onLine) {
        clearInterval(state.timers.roomPoller);
        const retryDelay = Math.min(8000, NORMAL_ROOM_POLL_INTERVAL_MS * (2 ** Math.min(state.syncFailures - 1, 3)));
        state.timers.roomPollMode = "normal";
        state.timers.roomPoller = setInterval(pollRoomState, retryDelay);
      }
      setConnectionStatus(navigator.onLine ? "同期エラー・再試行中" : "オフライン", true);
      const noticeTarget = state.room.status === "lobby" ? "lobbyMessage" : "wordMessage";
      const retryHint = state.syncFailures >= 3 ? "通信を確認しています。復帰すると自動で同期します。" : "自動で再試行します。";
      setNotice(noticeTarget, `同期に失敗しました。 ${retryHint}`, "bad");
    }
  } finally {
    if (state.socialEpoch === pollEpoch) state.pollInFlight = false;
  }
}

// ==========================================
// 6. 画面描画（ロビー・ゲーム・リザルト）
// ==========================================
function triggerTurnChangeEffect() {
  const banner = $("turnStatus");
  if (!banner) return;
  banner.classList.remove("turn-changed");
  void banner.offsetWidth;
  banner.classList.add("turn-changed");
  clearTimeout(state.timers.turnEffect);
  state.timers.turnEffect = window.setTimeout(() => banner.classList.remove("turn-changed"), 850);
}

function triggerWordAcceptedEffect() {
  const card = document.querySelector(".play-card");
  if (!card) return;
  card.classList.remove("word-accepted");
  void card.offsetWidth;
  card.classList.add("word-accepted");
  clearTimeout(state.timers.successEffect);
  state.timers.successEffect = window.setTimeout(() => card.classList.remove("word-accepted"), 700);
}

function renderPlayerRow(player, index, inGame = false) {
  const isCurrent = inGame && index === state.room.game_state?.turnIndex;
  const isOut = player.alive === false;
  const isHost = player.id === state.room.host_id;
  const isSelf = player.id === playerId;
  const score = Number(player.score || 0);
  const scoreRank = inGame && state.room.mode === "score"
    ? [...getPlayers()].sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).findIndex(item => item.id === player.id) + 1
    : null;
  const statusText = isOut ? "脱落" : isCurrent ? "回答中" : inGame ? "待機中" : "参加中";
  const isOnline = state.onlinePlayerIds.has(player.id);
  const connectionText = state.presenceStatus === "connected" ? (isOnline ? "接続中" : "応答なし") : "接続状態確認中";

  return `
    <div class="player-row ${isCurrent ? "current" : ""} ${isOut ? "dead" : ""} ${isSelf ? "self-player" : ""}">
      <span class="player-main">
        <span class="player-name">
          ${escapeHtml(player.name)}
          ${isHost ? '<span class="host-tag">HOST</span>' : ""}
          ${isSelf ? '<span class="self-tag">YOU</span>' : ""}
        </span>
        <span class="player-status">${statusText}<span class="player-connection ${state.presenceStatus === "connected" ? (isOnline ? "online" : "offline") : "unknown"}"><i></i>${connectionText}</span></span>
      </span>
      <span class="player-meta">
        ${scoreRank ? `<b class="player-rank">${scoreRank}位</b>` : ""}
        ${state.room.mode === "score" && inGame ? `<b class="player-score">${score.toLocaleString("ja-JP")} pt</b>` : ""}
        ${!inGame ? (isHost ? "ホスト" : "参加者") : ""}
      </span>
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
  const roomRules = room.game_state?.customRules || {};
  const rulesSummary = $("lobbyRulesSummary");
  if (rulesSummary) rulesSummary.textContent = describeRoomRules(roomRules);
  const editor = $("lobbyRuleEditor");
  if (editor) {
    editor.classList.toggle("host-can-edit", isHost && room.status === "lobby");
    editor.querySelectorAll("input,select,button").forEach(node => { node.disabled = !isHost || room.status !== "lobby"; });
    if (!editor.dataset.initialized || !editor.open) {
      fillLobbyRules(roomRules);
      editor.dataset.initialized = "true";
    }
    editor.classList.toggle("hidden", room.status !== "lobby");
  }
  $("playerCount").textContent = `${list.length}/${room.max_players} PLAYERS`;
  $("lobbyPlayers").innerHTML = list.map((p, i) => renderPlayerRow(p, i, false)).join("");

  $("start").disabled = !isHost || list.length < 2 || room.status !== "lobby" || state.startInFlight;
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
  const matchTimerBox = $("matchTimerBox");
  if (matchTimerBox) matchTimerBox.classList.toggle("hidden", room.mode !== "score");
  renderMultiHistory();
  if (room.status === "finished" && room.game_state?.matchEndReason === "time_limit") {
    $("finishedMessage").textContent = "3分間の試合時間が終了しました。";
  } else if (room.status === "finished") {
    $("finishedMessage").textContent = "対戦が終了しました。";
  }

  const currentPlayer = getCurrentPlayer();
  const specialChallengeState = room.game_state?.specialChallenge || {};
  const specialChallengeSelecting = room.status === "playing" && room.game_state?.customRules?.style === "special_challenge" && specialChallengeState.phase === "selecting";
  renderSpecialChallengeController(room, currentPlayer);
  const specialChallengePanel = $("specialChallengeLive");
  const specialChallengeActive = room.status === "playing" && room.game_state?.customRules?.style === "special_challenge" && specialChallengeState.phase === "answering";
  specialChallengePanel?.classList.toggle("hidden", !specialChallengeActive);
  if (specialChallengeActive) {
    const active = specialChallengeState.active || null;
    $("specialChallengeTurn").textContent = "TURN " + (room.game_state?.turnCount || 1);
    $("specialChallengeTitle").textContent = specialChallengeTitle(active);
    $("specialChallengeDescription").textContent = specialChallengeDescription(active);
    $("specialChallengeLive").querySelector("small:last-child").textContent = active ? "この制限は今回の回答者に適用されます。" : "制限の提出がなかったため、今回は制限なしです。";
  }
  const turnStatus = $("turnStatus");
  if (turnStatus) {
    const myTurn = isMyTurn();
    const active = room.status === "playing";
    turnStatus.classList.toggle("my-turn", active && myTurn);
    turnStatus.classList.toggle("waiting-turn", active && !myTurn);
    $("turnStatusTitle").textContent = !active
      ? (room.status === "finished" ? "対戦終了" : "ゲーム準備中")
      : specialChallengeSelecting && myTurn ? "制限の決定中です"
      : myTurn ? "あなたの番です！" : `${currentPlayer?.name || "他のプレイヤー"} のターン`;
    const alivePlayers = list.filter(player => player.alive !== false);
    const currentIndex = alivePlayers.findIndex(player => player.id === currentPlayer?.id);
    const nextNames = currentIndex >= 0 && alivePlayers.length > 1
      ? Array.from({ length: Math.min(3, alivePlayers.length - 1) }, (_, index) =>
          alivePlayers[(currentIndex + index + 1) % alivePlayers.length]?.name
        ).filter(Boolean)
      : [];
    const queueNode = $("turnQueuePlayers");
    if (queueNode) {
      queueNode.textContent = active && nextNames.length
        ? nextNames.join("  →  ")
        : active ? "次のプレイヤーを待っています" : "対戦開始後に表示されます";
    }
    $("turnStatusDetail").textContent = !active
      ? (room.status === "finished" ? "最終結果を確認しましょう。" : "ゲーム開始を待っています。")
      : specialChallengeSelecting && myTurn ? "ほかのプレイヤーが制限を選んでいます。"
      : myTurn ? (nextNames.length ? `回答してください。次は ${nextNames[0]} です。` : "制限時間内に英単語を入力してください。")
      : (nextNames.length ? `次の順番：${nextNames.join(" → ")}` : "次のターンに備えて、次の単語を考えてみましょう。");
  }

  const lastWord = room.game_state?.lastWord || "";
  if (state.lastRenderedWord !== null && state.lastRenderedWord !== lastWord && lastWord) {
    const wordCard = $("lastWord");
    wordCard?.classList.remove("word-updated");
    requestAnimationFrame(() => wordCard?.classList.add("word-updated"));
    window.setTimeout(() => wordCard?.classList.remove("word-updated"), 750);
  }
  state.lastRenderedWord = lastWord;
  $("lastWordFront").textContent = lastWord || "START";
  $("speakWordBtn")?.classList.toggle("hidden", !lastWord);
  if (state.meaningWord !== lastWord) {
    state.meaningWord = lastWord;
    state.meaningVisible = false;
    $("lastWord").classList.remove("is-flipped");
    $("lastWordBack").textContent = "意味を表示";
  }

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

  const canInput = isMyTurn() && !state.busy && !specialChallengeSelecting;
  $("submitWord").disabled = !canInput;
  $("wordInput").disabled = !canInput;

  if (room.status === "playing") {
    if (specialChallengeSelecting && isMyTurn()) {
      setNotice("wordMessage", "制限の抽選が終わるまで入力できません。");
    } else if (!isMyTurn()) {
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

function renderMultiHistory() {
  const container = $("multiHistory");
  if (!container || !state.room) return;
  const history = state.room.game_state?.wordHistory || [];
  if (!history.length) {
    container.innerHTML = '<span class="restriction-empty">まだ単語はありません</span>';
    return;
  }
  container.innerHTML = [...history].slice(-30).reverse().map((item) => {
    const rarity = item.rarity === "ultra_rare" ? "ULTRA RARE" :
      item.rarity === "rare" ? "RARE" : item.rarity === "common" ? "COMMON" : "";
    const combo = Number(item.combo || 0);
    return `<article class="history-word-card">
      <div class="history-word-main"><strong>${escapeHtml(item.word)}</strong><span>${escapeHtml(item.playerName || "Player")}</span></div>
      <div class="history-word-meta"><span>${Number(item.points || 0)} pt</span>${rarity ? `<span>${rarity}</span>` : ""}${combo > 1 ? `<span>${combo} COMBO</span>` : ""}</div>
    </article>`;
  }).join("");
}

function renderResultScreen(list) {
  const isSurvival = state.room.mode === "survival";
  const sorted = isSurvival
    ? [...list].sort((a, b) => Number(a.alive === false) - Number(b.alive === false))
    : [...list].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));

  const winner = sorted[0];
  if (isSurvival) {
    $("resultSummary").textContent = winner && winner.alive !== false
      ? `勝者：${winner.name}`
      : "勝者なし";
  } else {
    const topScore = Number(winner?.score || 0);
    const topPlayers = sorted.filter((p) => Number(p.score || 0) === topScore);
    const topNames = topPlayers.map((p) => p.name).join("・");
    $("resultSummary").textContent = topPlayers.length > 1
      ? `引き分け：${topNames}（${topScore} pt）`
      : `最高得点：${topNames || "—"}（${topScore} pt）`;
  }

  let previousScore = null;
  let previousRank = 0;
  $("resultPlayers").innerHTML = sorted.map((p, i) => {
    let rank;
    if (isSurvival) {
      rank = p.alive === false ? "OUT" : "1位";
    } else {
      const score = Number(p.score || 0);
      if (score !== previousScore) previousRank = i + 1;
      previousScore = score;
      rank = `${previousRank}位`;
    }
    const badge = isSurvival
      ? (p.alive === false ? "OUT" : "WINNER")
      : `${Number(p.score || 0)} pt`;
    return `
      <div class="player-row">
        <span class="player-name">${rank} ${escapeHtml(p.name)}${p.id === playerId ? "（あなた）" : ""}</span>
        <span class="player-meta">${badge}</span>
      </div>
    `;
  }).join("");

  const wordHistory = state.room.game_state?.wordHistory || [];
  const uniquePlayers = new Set(wordHistory.map(item => item.playerId || item.player_id || item.playerName).filter(Boolean));
  const longest = wordHistory.reduce((best, item) => String(item.word || "").length > String(best?.word || "").length ? item : best, null);
  const insights = $("resultInsights");
  if (insights) {
    const cards = [
      ["使用単語", `${wordHistory.length}語`],
      ["参加プレイヤー", `${uniquePlayers.size || list.length}人`],
      ["最長単語", longest?.word || "—"],
      ["ゲームモード", isSurvival ? "SURVIVAL" : "SCORE"]
    ];
    insights.innerHTML = cards.map(([label, value]) => `<div class="result-insight"><small>${label}</small><strong>${escapeHtml(value)}</strong></div>`).join("");
  }

  // 対戦終了後も、今回の単語履歴を結果画面から確認できるようにする。
  const historyEl = $("resultWordHistory");
  if (historyEl) {
    if (!wordHistory.length) {
      historyEl.innerHTML = '<p class="restriction-empty">この対戦で使われた単語はありません。</p>';
    } else {
      historyEl.innerHTML = [...wordHistory].reverse().map((item, index) => {
        const rarity = item.rarity === "ultra_rare" ? "ULTRA RARE" :
          item.rarity === "rare" ? "RARE" : item.rarity === "common" ? "COMMON" : "";
        return `<article class="result-word-row">
          <span class="result-word-index">${wordHistory.length - index}</span>
          <div class="result-word-main"><strong>${escapeHtml(item.word)}</strong><small>${escapeHtml(item.playerName || "Player")}</small></div>
          <span class="result-word-points">${Number(item.points || 0)} pt${rarity ? `<small>${rarity}</small>` : ""}</span>
        </article>`;
      }).join("");
    }
  }
}

function renderCountdownTimer() {
  const timerEl = $("timer");
  if (!timerEl) return;

  if (!state.room || state.room.status !== "playing") {
    timerEl.textContent = state.room?.status === "finished" ? "END" : "--";
    timerEl.classList.remove("urgent");
    const matchTimerEl = $("matchTimer");
    if (matchTimerEl) {
      matchTimerEl.textContent = state.room?.status === "finished" && state.room.mode === "score" ? "END" : "--:--";
      matchTimerEl.classList.remove("urgent");
    }
    return;
  }

  const deadline = Number(state.room.game_state?.deadline || 0);
  const secondsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  timerEl.textContent = secondsLeft;
  timerEl.classList.toggle("urgent", secondsLeft <= 5);

  // 締切直前だけ同期頻度を上げ、時間切れ判定の待ち時間を短縮する。
  const matchDeadlineForPolling = Number(state.room.game_state?.matchDeadline || 0);
  const matchSecondsForPolling = state.room.mode === "score" && matchDeadlineForPolling
    ? Math.max(0, Math.ceil((matchDeadlineForPolling - Date.now()) / 1000))
    : Infinity;
  const urgentWindow = Math.min(secondsLeft, matchSecondsForPolling) <= 5;
  const nextPollMode = urgentWindow ? "urgent" : "normal";
  if (state.timers.roomPoller && state.timers.roomPollMode !== nextPollMode) {
    clearInterval(state.timers.roomPoller);
    state.timers.roomPollMode = nextPollMode;
    state.timers.roomPoller = setInterval(pollRoomState, urgentWindow ? URGENT_ROOM_POLL_INTERVAL_MS : NORMAL_ROOM_POLL_INTERVAL_MS);
  }

  const matchTimerEl = $("matchTimer");
  if (matchTimerEl) {
    const matchDeadline = Number(state.room.game_state?.matchDeadline || 0);
    if (state.room.mode !== "score" || !matchDeadline) {
      matchTimerEl.textContent = "--:--";
      matchTimerEl.classList.remove("urgent");
    } else {
      const totalSeconds = Math.max(0, Math.ceil((matchDeadline - Date.now()) / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      matchTimerEl.textContent = `${minutes}:${String(seconds).padStart(2, "0")}`;
      matchTimerEl.classList.toggle("urgent", totalSeconds <= 15);
    }
  }
}

async function toggleLastWordMeaning() {
  const word = state.room?.game_state?.lastWord || "";
  const card = $("lastWord");
  const back = $("lastWordBack");
  if (!word || !card || !back) return;
  if (card.classList.contains("is-flipped")) {
    card.classList.remove("is-flipped");
    return;
  }
  back.textContent = "意味を検索しています…";
  card.classList.add("is-flipped");
  const requestedWord = word;
  try {
    const entry = await lookupDictionaryWord(word);
    if (state.room?.game_state?.lastWord !== requestedWord || !card.classList.contains("is-flipped")) return;
    let japanese = entry.japanese;
    if (!japanese) japanese = await lookupJapaneseMeaning(word, entry);
    if (state.room?.game_state?.lastWord !== requestedWord || !card.classList.contains("is-flipped")) return;
    const partNamesJa = {
      noun: "名詞",
      verb: "動詞",
      adjective: "形容詞",
      adverb: "副詞",
      pronoun: "代名詞",
      preposition: "前置詞",
      conjunction: "接続詞",
      interjection: "感嘆詞",
      determiner: "限定詞",
      article: "冠詞",
      numeral: "数詞",
      "proper noun": "固有名詞",
      "auxiliary verb": "助動詞",
      particle: "助詞"
    };
    const partsJa = [...new Set((entry.parts || []).map(part => partNamesJa[String(part).toLowerCase()]).filter(Boolean))];
    const pos = partsJa.length ? `（${partsJa.join("・")}）` : "";
    back.textContent = (japanese || (entry.definitions?.[0] ? "英語の説明：" + entry.definitions[0] : "日本語訳を取得できませんでした")) + pos;
  } catch (error) {
    if (state.room?.game_state?.lastWord === requestedWord && card.classList.contains("is-flipped")) {
      back.textContent = error.message || "意味を取得できませんでした。";
    }
  }
}

// ==========================================
// 7. ゲーム進行（開始・単語送信・退出）
// ==========================================
async function handleStartGame() {
  if (!state.room || state.startInFlight || state.room.status !== "lobby") return;
  state.startInFlight = true;
  const startingRoomCode = state.room.id;
  const startingEpoch = state.socialEpoch;
  $("start").disabled = true;

  try {
    state.usedLemmas.clear();
    const startedRoom = await rpc("wc2_start", {
      p_id: startingRoomCode,
      p_pid: playerId
    });
    if (!state.room || state.room.id !== startingRoomCode || state.socialEpoch !== startingEpoch) return;
    state.room = startedRoom;
    renderAll();
    showScreen("gameScreen");
    if (isMyTurn()) $("wordInput")?.focus({ preventScroll: true });
  } catch (error) {
    if (state.room?.id === startingRoomCode && state.socialEpoch === startingEpoch) setNotice("lobbyMessage", `開始できません：${error.message}`, "bad");
  } finally {
    if (state.socialEpoch === startingEpoch) state.startInFlight = false;
    if (state.room?.id === startingRoomCode && state.socialEpoch === startingEpoch) renderAll();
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

  const submittingRoomCode = state.room.id;
  const submittingEpoch = state.socialEpoch;
  state.busy = true;
  $("wordArea")?.setAttribute("aria-busy", "true");
  $("submitWord").disabled = true;
  $("wordInput").disabled = true;
  setNotice("wordMessage", "サーバーで単語を判定しています…");

  let resultMessage = "";
  let resultKind = "";
  try {
    // 有効性・重複・原形・得点はサーバー側で確定する。外部辞書APIを待たず即送信。
    const updatedRoom = await rpc("wc2_word", {
      p_id: submittingRoomCode,
      p_pid: playerId,
      p_word: rawInput
    });
    if (!state.room || state.room.id !== submittingRoomCode || state.socialEpoch !== submittingEpoch) return;
    state.room = updatedRoom;
    state.usedLemmas.add(rawInput);
    triggerWordAcceptedEffect();
    $("wordInput").value = "";
    resultMessage = `正解！ ${rawInput}`;
    resultKind = "good";
  } catch (error) {
    resultMessage = error.message || "送信に失敗しました。";
    resultKind = "bad";
  } finally {
    if (state.socialEpoch !== submittingEpoch) return;
    state.busy = false;
    $("wordArea")?.removeAttribute("aria-busy");
    if (!state.room || state.room.id !== submittingRoomCode) return;
    renderAll();
    if (resultMessage) setNotice("wordMessage", resultMessage, resultKind);
    if (isMyTurn()) $("wordInput")?.focus({ preventScroll: true });
  }
}
function handleLeaveRoom() {
  if (state.room?.status === "playing") {
    if (!confirm("ゲーム中です。ホームに戻りますか？")) return;
  }
  stopAllTimers();
  clearTimeout(state.timers.turnNotice);
  $("turnNotification")?.classList.remove("visible");
  state.socialEpoch += 1;
  localStorage.removeItem("wc_active_room");
  state.room = null;
  state.pollInFlight = false;
  state.busy = false;
  state.startInFlight = false;
  state.roomActionInFlight = false;
  state.chatSending = false;
  state.reactionSending = false;
  $("chatInput").disabled = false;
  $("chatForm")?.removeAttribute("aria-busy");
  const chatSendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (chatSendButton) chatSendButton.disabled = false;
  $("reactionBar")?.removeAttribute("aria-busy");
  $("reactionBar")?.querySelectorAll("button").forEach(button => { button.disabled = false; });
  $("wordArea")?.removeAttribute("aria-busy");
  $("create").disabled = !state.connected;
  $("join").disabled = !state.connected;
  state.usedLemmas.clear();
  $("chatToggle")?.classList.add("hidden");
  closeChatDrawer();
  setEntryError("");
  showScreen("homeScreen");
}

// ==========================================
// 8. ルーム内オンライン状態（Supabase Realtime Presence）
// ==========================================
function stopRoomPresence() {
  const channel = state.presenceChannel;
  state.presenceChannel = null;
  state.onlinePlayerIds = new Set();
  state.presenceStatus = "unknown";
  if (channel) {
    try {
      getSupabaseClient()?.removeChannel(channel);
    } catch (error) {
      console.warn("Presence cleanup warning:", error.message);
    }
  }
}

function startRoomPresence() {
  stopRoomPresence();
  const client = getSupabaseClient();
  const roomCode = state.room?.id;
  const epoch = state.socialEpoch;
  if (!client || !roomCode || state.room?.status === "finished") return;

  const channel = client.channel(`wc-presence:${roomCode}`, {
    config: { presence: { key: playerId } }
  });
  state.presenceChannel = channel;

  channel.on("presence", { event: "sync" }, () => {
    if (state.presenceChannel !== channel || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    const presence = channel.presenceState();
    const online = new Set();
    for (const entries of Object.values(presence)) {
      for (const entry of entries) {
        if (entry?.playerId) online.add(entry.playerId);
      }
    }
    state.onlinePlayerIds = online;
    state.presenceStatus = "connected";
    state.lastPresenceSyncAt = Date.now();
    renderAll();
  });

  channel.subscribe(async status => {
    if (state.presenceChannel !== channel || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    if (status === "SUBSCRIBED") {
      try {
        await channel.track({
          playerId,
          playerName: getPlayerName(),
          onlineAt: new Date().toISOString()
        });
      } catch (error) {
        console.warn("Presence tracking warning:", error.message);
      }
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      state.lastPresenceSyncAt = 0;
      state.presenceStatus = "unknown";
      state.onlinePlayerIds = new Set();
      renderAll();
    }
  });
}

// ==========================================
// 9. チャット & リアクション機能
// ==========================================
function startSocialPolling() {
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  state.lastChatId = null;
  state.lastMarkedChatId = null;
  state.lastReactionId = null;
  state.chatReadBy = [];
  state.chatUnreadCount = 0;
  renderChatUnread();

  const roomCode = state.room?.id;
  const epoch = state.socialEpoch;
  let syncInFlight = false;
  const syncSocial = async () => {
    if (syncInFlight || !state.room || state.room.id !== roomCode || state.socialEpoch !== epoch) return;
    syncInFlight = true;
    try {
      await Promise.all([fetchChatMessages(roomCode, epoch), fetchReactions(roomCode, epoch)]);
    } catch (error) {
      if (state.room?.id === roomCode && state.socialEpoch === epoch) {
        console.warn("Social sync warning:", error.message);
      }
    } finally {
      syncInFlight = false;
    }
  };

  syncSocial();
  state.timers.chatPoller = setInterval(syncSocial, CHAT_POLL_INTERVAL_MS);
}

function chatReadStorageKey(roomCode) {
  return `wc_chat_read_${roomCode}_${playerId}`;
}

function showChatNotification(item) {
  const toast = $("chatNotification");
  if (!toast || !item) return;
  toast.innerHTML = `<strong>${escapeHtml(item.player_name || "Player")}</strong><span>${escapeHtml(item.message)}</span>`;
  toast.classList.add("visible");
  clearTimeout(state.timers.chatNotice);
  state.timers.chatNotice = window.setTimeout(() => toast.classList.remove("visible"), 3600);
}

function renderChatUnread() {
  const badge = $("chatUnread");
  if (!badge) return;
  badge.textContent = state.chatUnreadCount > 99 ? "99+" : String(state.chatUnreadCount);
  badge.classList.toggle("hidden", state.chatUnreadCount <= 0);
  badge.classList.toggle("has-count", state.chatUnreadCount > 0);
  $("chatToggle")?.setAttribute("aria-label", state.chatUnreadCount > 0
    ? `チャットを開く。未読${state.chatUnreadCount}件`
    : "チャットを開く");
}

async function fetchChatReads(roomCode, epoch) {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("chat_reads")
    .select("player_id,player_name,last_read_at")
    .eq("room_code", roomCode);
  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return [];
  state.chatReadBy = data || [];
  return state.chatReadBy;
}

async function markChatRead(roomCode, epoch, newestMessage) {
  if (!roomCode || !newestMessage || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const readAt = new Date().toISOString();
  const { error } = await getSupabaseClient().from("chat_reads").upsert({
    room_code: roomCode,
    player_id: playerId,
    player_name: getPlayerName(),
    last_read_at: readAt
  }, { onConflict: "room_code,player_id" });
  if (error) throw error;
  localStorage.setItem(chatReadStorageKey(roomCode), readAt);
  state.lastMarkedChatId = newestMessage.id;
  state.chatUnreadCount = 0;
  renderChatUnread();
  await fetchChatReads(roomCode, epoch);
}

async function fetchChatMessages(roomCode, epoch) {
  if (!roomCode || !state.connected || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("chat_messages")
    .select("id,player_id,player_name,message,created_at")
    .eq("room_code", roomCode)
    .order("created_at", { ascending: true })
    .limit(100);

  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;

  const feed = $("chatFeed");
  const messages = data || [];
  const drawerOpen = $("chatDrawer")?.classList.contains("open");
  let lastReadAt = localStorage.getItem(chatReadStorageKey(roomCode));
  if (!lastReadAt && messages.length) {
    lastReadAt = messages[messages.length - 1].created_at;
    localStorage.setItem(chatReadStorageKey(roomCode), lastReadAt);
  }
  lastReadAt ||= new Date(0).toISOString();
  const previousUnreadCount = state.chatUnreadCount;
  state.chatUnreadCount = messages.filter(item =>
    item.player_id !== playerId && new Date(item.created_at).getTime() > new Date(lastReadAt).getTime()
  ).length;
  const newestMessage = messages[messages.length - 1];
  if (!drawerOpen && state.lastChatId && newestMessage?.id !== state.lastChatId && state.chatUnreadCount > previousUnreadCount && newestMessage?.player_id !== playerId) {
    showChatNotification(newestMessage);
  }
  if (newestMessage) state.lastChatId = newestMessage.id;
  renderChatUnread();

  if (!messages.length) {
    feed.innerHTML = '<p class="chat-empty">メッセージはまだありません。</p>';
    return;
  }

  if (drawerOpen && newestMessage.id !== state.lastMarkedChatId) {
    try {
      await markChatRead(roomCode, epoch, newestMessage);
    } catch (readError) {
      console.warn("Chat read receipt warning:", readError.message);
    }
  } else {
    await fetchChatReads(roomCode, epoch);
  }

  feed.innerHTML = messages.map((item) => {
    const timeStr = new Date(item.created_at).toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit"
    });
    const readCount = state.chatReadBy.filter(read =>
      read.player_id !== playerId && read.last_read_at && new Date(read.last_read_at) >= new Date(item.created_at)
    ).length;
    return `
      <article class="chat-message ${item.player_id === playerId ? "mine" : ""}">
        <div class="chat-author">${escapeHtml(item.player_name || "Player")}</div>
        <div class="chat-text">${escapeHtml(item.message)}</div>
        <div class="chat-time">${timeStr}${item.player_id === playerId && readCount ? ` · 既読 ${readCount}` : ""}</div>
      </article>
    `;
  }).join("");

  const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  if (wasNearBottom || !drawerOpen) feed.scrollTop = feed.scrollHeight;
}

async function fetchReactions(roomCode, epoch) {
  if (!roomCode || !state.connected || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("reactions")
    .select("id,player_id,player_name,emoji,created_at")
    .eq("room_code", roomCode)
    .order("created_at", { ascending: false })
    .limit(12);

  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch || !data?.length) return;

  const newest = data[0];
  if (state.lastReactionId && newest.id !== state.lastReactionId && newest.player_id !== playerId) {
    spawnReactionPopup(newest);
  }
  state.lastReactionId = newest.id;
}

function spawnReactionPopup(item) {
  const layer = $("reactionFloats");
  if (!layer) return;

  const drawerOpen = $("chatDrawer")?.classList.contains("open");
  const drawerWidth = drawerOpen ? Math.min(390, window.innerWidth) : 0;
  const visibleWidth = window.innerWidth - drawerWidth;
  if (visibleWidth < 150) return;

  const node = document.createElement("div");
  node.className = "reaction-pop";
  node.textContent = `${item.emoji} ${item.player_name || "Player"}`;
  const maxLeft = Math.max(12, visibleWidth - 190);
  const left = 12 + Math.random() * Math.max(0, maxLeft - 12);
  const top = 14 + Math.random() * Math.max(0, window.innerHeight * 0.76 - 70);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  layer.appendChild(node);
  window.setTimeout(() => node.remove(), 2300);
}

function openChatDrawer() {
  $("chatDrawer")?.classList.add("open");
  $("chatDrawer")?.setAttribute("aria-hidden", "false");
  $("chatToggle")?.setAttribute("aria-expanded", "true");
  $("chatInput")?.focus({ preventScroll: true });
  if (state.room) fetchChatMessages(state.room.id, state.socialEpoch).catch(error => console.warn("Chat open sync warning:", error.message));
}

function closeChatDrawer() {
  const drawer = $("chatDrawer");
  const shouldRestoreFocus = Boolean(drawer?.contains(document.activeElement));
  drawer?.classList.remove("open");
  drawer?.setAttribute("aria-hidden", "true");
  $("chatToggle")?.setAttribute("aria-expanded", "false");
  if (shouldRestoreFocus && !$("chatToggle")?.classList.contains("hidden")) $("chatToggle")?.focus({ preventScroll: true });
}

function updateChatComposer() {
  const input = $("chatInput");
  const counter = $("chatCharCount");
  const sendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (!input) return;
  const length = input.value.length;
  if (counter) {
    counter.textContent = `${length}/300`;
    counter.classList.toggle("near-limit", length >= 270);
  }
  if (sendButton) sendButton.disabled = !input.value.trim() || length > 300 || state.chatSending || !state.connected;
}

async function handleSendChat(event) {
  event.preventDefault();
  const message = $("chatInput").value.trim();
  if (!message || !state.room || !state.connected || state.chatSending) return;

  const roomCode = state.room.id;
  const epoch = state.socialEpoch;
  state.chatSending = true;
  $("chatInput").disabled = true;
  $("chatForm")?.setAttribute("aria-busy", "true");
  const sendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (sendButton) sendButton.disabled = true;
  const footnote = $("chatFootnote");
  if (footnote) footnote.textContent = "送信中…";

  try {
    await rpc("wc2_chat_send", { p_id: roomCode, p_message: message });
    if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    $("chatInput").value = "";
    updateChatComposer();
    try {
      await fetchChatMessages(roomCode, epoch);
    } catch (refreshError) {
      console.warn("Chat refresh warning:", refreshError.message);
    }
    if (footnote) footnote.textContent = "チャットでは個人情報を送らないでください。";
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      console.warn("Chat send error:", error.message);
      if (footnote) footnote.textContent = "送信できませんでした。接続を確認して再度お試しください。";
    }
  } finally {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      state.chatSending = false;
      $("chatForm")?.removeAttribute("aria-busy");
      $("chatInput").disabled = false;
      updateChatComposer();
      $("chatInput").focus({ preventScroll: true });
    }
  }
}

async function handleSendReaction(emoji) {
  if (!state.room || !state.connected || !ALLOWED_REACTIONS.includes(emoji) || state.reactionSending) return;

  const roomCode = state.room.id;
  const epoch = state.socialEpoch;
  const bar = $("reactionBar");
  state.reactionSending = true;
  bar?.setAttribute("aria-busy", "true");
  bar?.querySelectorAll("button").forEach(button => { button.disabled = true; });
  try {
    await rpc("wc2_reaction_send", { p_id: roomCode, p_emoji: emoji });
    if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    spawnReactionPopup({ emoji, player_name: getPlayerName() });
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      console.warn("Reaction send error:", error.message);
    }
  } finally {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      state.reactionSending = false;
      bar?.removeAttribute("aria-busy");
      bar?.querySelectorAll("button").forEach(button => { button.disabled = false; });
    }
  }
}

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
function updateAccountStatus(message = "") {
  const user = state.accountUser;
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
async function openProfile() {
  showScreen("profileScreen");
  const profileEpoch = ++state.profileEpoch;
  if ($("profileDisplayName")) $("profileDisplayName").textContent = getPlayerName();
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

// ==========================================
// 9. イベントリスナー登録
// ==========================================
function bindEvents() {
  // URLと画面を同期し、ブラウザの戻る・進むにも対応する。
  window.addEventListener("popstate", restoreScreenFromUrl);
  window.addEventListener("offline", handleNetworkOffline);
  window.addEventListener("online", handleNetworkOnline);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !state.room || !state.connected) return;
    pollRoomState();
    fetchChatMessages(state.room.id, state.socialEpoch).catch(() => {});
    fetchReactions(state.room.id, state.socialEpoch).catch(() => {});
    if (!state.presenceChannel && state.room.status !== "finished") startRoomPresence();
  });
  window.addEventListener("wc-screen-change", event => {
    const screenId = event.detail?.screenId;
    if (SCREEN_ROUTES[screenId]) showScreen(screenId);
  });
  $("homeBrand")?.addEventListener("click", event => {
    event.preventDefault();
    if (state.room) handleLeaveRoom();
    else {
      showScreen("homeScreen");
      window.dispatchEvent(new CustomEvent("wc-screen-restore", { detail: { screenId: "homeScreen" } }));
    }
  });

  // ホームのモード選択
  $("openOnline")?.addEventListener("click", () => showScreen("onlineSetupScreen"));
  $("closeOnline")?.addEventListener("click", () => showScreen("homeScreen"));
  document.querySelectorAll('input[name="playStyle"], #minWordLength, #maxWordLength, #forbiddenLetters, #requiredLetters, #requiredMode, #wordDifficulty')
    .forEach(node => node.addEventListener("input", renderCustomRulesHint));
  document.querySelectorAll('input[name="playStyle"]').forEach(node => node.addEventListener("change", event => {
    renderCustomRulesHint();
    showPlayStyleDetail(event.target.value);
  }));
  document.querySelectorAll(".style-choice").forEach(card => card.addEventListener("click", () => {
    const radio = card.querySelector('input[name="playStyle"]');
    if (!radio) return;
    radio.checked = true;
    renderCustomRulesHint();
    showPlayStyleDetail(radio.value);
  }));
  $("styleDetailBack")?.addEventListener("click", () => {
    if ($("stylePickerView")) $("stylePickerView").hidden = false;
    if ($("styleDetailView")) $("styleDetailView").hidden = true;
    if ($("styleRulePanel")) $("styleRulePanel").hidden = true;
  });
  renderCustomRulesHint();
  if ($("stylePickerView")) $("stylePickerView").hidden = false;
  if ($("styleDetailView")) $("styleDetailView").hidden = true;
  if ($("styleRulePanel")) $("styleRulePanel").hidden = true;
  $("saveLobbyRules")?.addEventListener("click", saveLobbyRules);
  $("specialChallengeChooseLetter")?.addEventListener("click", () => { state.specialChallengeType = "letter"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeChoosePos")?.addEventListener("click", () => { state.specialChallengeType = "pos"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeChooseLength")?.addEventListener("click", () => { state.specialChallengeType = "length"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeBack")?.addEventListener("click", () => { state.specialChallengeStep = "type"; state.specialChallengeType = ""; state.specialChallengeValue = ""; renderAll(); });
  $("specialChallengeLetterGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-letter]"); if (!button) return;
    state.specialChallengeValue = button.dataset.letter;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengePosGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-pos]"); if (!button) return;
    state.specialChallengeValue = button.dataset.pos;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengeLengthGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-length]"); if (!button) return;
    state.specialChallengeValue = button.dataset.length;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengeSubmit")?.addEventListener("click", submitSpecialChallenge);

  // アカウント
  // 日本語IMEの変換中は入力値を加工しない。確定後にだけ正規化する。
  $("createRoomCode")?.addEventListener("compositionstart", () => {
    $("createRoomCode").dataset.composing = "true";
  });
  $("createRoomCode")?.addEventListener("compositionend", () => {
    delete $("createRoomCode").dataset.composing;
    $("createRoomCode").value = normalizeRoomCode($("createRoomCode").value);
  });
  $("createRoomCode")?.addEventListener("input", event => {
    if (event.isComposing || $("createRoomCode").dataset.composing === "true") return;
    $("createRoomCode").value = normalizeRoomCode($("createRoomCode").value);
  });
  $("createRoomCode")?.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat) {
      event.preventDefault();
      handleCreateRoom();
    }
  });
  $("player")?.addEventListener("change", saveProfileName);
  $("accountUpgrade")?.addEventListener("click", saveGuestAccount);
  $("accountLogin")?.addEventListener("click", loginExistingAccount);
  $("accountLogout")?.addEventListener("click", () => { void logoutToGuest(); });

  // プロフィール・ランキング（アカウントメニューから）
  $("accountProfileOpen")?.addEventListener("click", () => {
    $("accountPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    openProfile();
  });
  $("accountRankingsOpen")?.addEventListener("click", () => {
    $("accountPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    openRankings();
  });

  // プロフィール
  $("profileOpen")?.addEventListener("click", openProfile);
  $("rankingsOpen")?.addEventListener("click", openRankings);
  $("rankingCategory")?.addEventListener("change", openRankings);
  $("rankingsRefresh")?.addEventListener("click", openRankings);
  $("profileBack")?.addEventListener("click", () => showScreen("homeScreen"));
  $("rankingsBack")?.addEventListener("click", () => showScreen("homeScreen"));

  // アカウントパネル
  $("accountToggle")?.addEventListener("click", () => {
    const panel = $("accountPanel");
    const isOpen = panel.classList.toggle("hidden") === false;
    $("accountToggle").setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      $("settingsPanel")?.classList.add("hidden");
      $("settingsToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  // 設定・テーマ
  $("settingsToggle")?.addEventListener("click", () => {
    const panel = $("settingsPanel");
    const isOpen = panel.classList.toggle("hidden") === false;
    $("settingsToggle").setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      $("accountPanel")?.classList.add("hidden");
      $("accountToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  // パネル外をクリックしたら閉じる
  document.addEventListener("click", event => {
    if (!event.target.closest("#accountPanel, #accountToggle")) {
      $("accountPanel")?.classList.add("hidden");
      $("accountToggle")?.setAttribute("aria-expanded", "false");
    }
    if (!event.target.closest("#settingsPanel, #settingsToggle")) {
      $("settingsPanel")?.classList.add("hidden");
      $("settingsToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    $("accountPanel")?.classList.add("hidden");
    $("settingsPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    $("settingsToggle")?.setAttribute("aria-expanded", "false");
  });
  $("darkTheme")?.addEventListener("click", () => applyTheme("dark"));
  $("lightTheme")?.addEventListener("click", () => applyTheme("light"));

  // ルーム作成・参加
  $("create")?.addEventListener("click", handleCreateRoom);
  $("join")?.addEventListener("click", handleJoinRoom);
  // 日本語IMEの変換中は入力値を加工しない。確定後にだけ正規化する。
  $("roomcode")?.addEventListener("compositionstart", () => {
    $("roomcode").dataset.composing = "true";
  });
  $("roomcode")?.addEventListener("compositionend", () => {
    delete $("roomcode").dataset.composing;
    $("roomcode").value = normalizeRoomCode($("roomcode").value);
  });
  $("roomcode")?.addEventListener("input", event => {
    if (event.isComposing || $("roomcode").dataset.composing === "true") return;
    $("roomcode").value = normalizeRoomCode($("roomcode").value);
  });
  $("roomcode")?.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat) {
      event.preventDefault();
      handleJoinRoom();
    }
  });

  // ロビー・ゲーム・リザルト操作
  $("start")?.addEventListener("click", handleStartGame);
  $("submitWord")?.addEventListener("click", handleSubmitWord);
  $("wordInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && !e.repeat) {
      e.preventDefault();
      handleSubmitWord();
    }
  });
  $("lastWord")?.addEventListener("click", toggleLastWordMeaning);
  $("togglePlayers")?.addEventListener("click", () => {
    const panel = $("gamePlayersCard");
    if (!panel) return;
    const isHidden = panel.classList.toggle("hidden");
    $("gameLayout")?.classList.toggle("players-collapsed", isHidden);
    const toggle = $("togglePlayers");
    toggle?.setAttribute("aria-pressed", String(!isHidden));
    if (toggle) toggle.textContent = isHidden ? "プレイヤーを表示 (P)" : "プレイヤーを隠す (P)";
  });
  $("speakWordBtn")?.addEventListener("click", () => {
    speakWord($("lastWordFront").textContent);
  });
  $("leave")?.addEventListener("click", handleLeaveRoom);
  $("backHome")?.addEventListener("click", handleLeaveRoom);
  $("resultHome")?.addEventListener("click", handleLeaveRoom);

  // ルームコードコピー
  $("copyCode")?.addEventListener("click", async () => {
    if (!state.room) return;
    const button = $("copyCode");
    const code = state.room.id;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const temporary = document.createElement("textarea");
        temporary.value = code;
        temporary.style.position = "fixed";
        temporary.style.opacity = "0";
        document.body.appendChild(temporary);
        temporary.select();
        const copied = document.execCommand("copy");
        temporary.remove();
        if (!copied) throw new Error("copy unavailable");
      }
      button.textContent = "コピーしました！";
      button.classList.add("copied");
    } catch (_) {
      button.textContent = code;
      button.classList.add("copy-failed");
    }
    clearTimeout(button._feedbackTimer);
    button._feedbackTimer = setTimeout(() => {
      if (!button.isConnected) return;
      button.textContent = "コードをコピー";
      button.classList.remove("copied", "copy-failed");
    }, 1800);
  });

  // チャット・リアクション
  $("chatToggle")?.addEventListener("click", openChatDrawer);
  $("chatClose")?.addEventListener("click", closeChatDrawer);
  $("chatForm")?.addEventListener("submit", handleSendChat);
  $("chatInput")?.addEventListener("input", updateChatComposer);
  updateChatComposer();
  $("reactionBar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-emoji]");
    if (btn) handleSendReaction(btn.dataset.emoji);
  });

  // 対戦中の履歴を開閉しても、ブラウザによる自動スクロールを起こさない。
  const toggleHistoryWithoutScroll = (summary) => {
    const details = summary.closest("details.multi-history-wrap");
    if (!details) return;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    details.open = !details.open;
    summary.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const root = document.documentElement;
      const previousBehavior = root.style.scrollBehavior;
      root.style.scrollBehavior = "auto";
      window.scrollTo(scrollX, scrollY);
      requestAnimationFrame(() => { root.style.scrollBehavior = previousBehavior; });
    });
  };
  $("multiHistory")?.closest("details")?.querySelector("summary")?.addEventListener("click", event => {
    event.preventDefault();
    toggleHistoryWithoutScroll(event.currentTarget);
  });
  $("multiHistory")?.closest("details")?.querySelector("summary")?.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggleHistoryWithoutScroll(event.currentTarget);
  });

  // キーボードショートカット
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const isTyping = target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

    if (!isTyping && !e.repeat && e.key.toLowerCase() === "c" && state.room) {
      e.preventDefault();
      $("chatDrawer").classList.contains("open") ? closeChatDrawer() : openChatDrawer();
    }
    if (!isTyping && e.code === "Space" && $("gameScreen").classList.contains("active") && isMyTurn() && !specialChallengeIsSelecting()) {
      e.preventDefault();
      $("wordInput")?.focus({ preventScroll: true });
    }
    if (!isTyping && !e.repeat && e.key.toLowerCase() === "p" && $("gameScreen").classList.contains("active")) {
      e.preventDefault();
      const panel = $("gamePlayersCard");
      if (panel) {
        const isHidden = panel.classList.toggle("hidden");
        const layout = $("gameLayout");
        layout?.classList.toggle("players-collapsed", isHidden);
        const toggle = $("togglePlayers");
        if (toggle) {
          toggle.setAttribute("aria-pressed", String(!isHidden));
          toggle.textContent = isHidden ? "プレイヤーを表示 (P)" : "プレイヤーを隠す (P)";
        }
      }
    }
    if (e.key === "Escape") {
      closeChatDrawer();
    }
  });
}

// アプリ起動
initApp();
  const rules = getCustomRulesDraft();
  if (rules.style === "special_challenge") {
    const hint = $("customRulesHint");
    if (hint) hint.textContent = "SPECIAL CHALLENGE：回答者以外の担当者が5秒以内に制限を決定。抽選後に回答スタート！";
    return;
  }
  const parts = [];
  if (rules.min_length > 2) parts.push(`最低${rules.min_length}文字`);
  if (rules.max_length > 0) parts.push(`最高${rules.max_length}文字`);
  if (rules.forbidden_letters) parts.push(`禁止文字：${rules.forbidden_letters.toUpperCase()}`);
  if (rules.required_letters) parts.push(`必須文字：${rules.required_letters.toUpperCase()}（${rules.required_mode === "all" ? "すべて" : "いずれか"}）`);
  if (rules.difficulty === "common") parts.push("一般的な単語のみ");
  const hint = $("customRulesHint");
  if (hint) hint.textContent = parts.length ? parts.join(" ／ ") : "制限なし。プレイスタイルのプリセットも組み合わせて設定できます。";
}

function getLobbyRulesDraft() {
  const style = $("lobbyPlayStyle")?.value || "classic";
  return {
    version: 1,
    style,
    min_length: style === "long_word" ? Math.max(6, Number($("lobbyMinLength")?.value || 2)) : Number($("lobbyMinLength")?.value || 2),
    max_length: Number($("lobbyMaxLength")?.value || 0),
    forbidden_letters: [...new Set(String($("lobbyForbidden")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join(""),
    required_letters: [...new Set(String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, ""))].join(""),
    required_mode: $("lobbyRequiredMode")?.value || "any",
    required_letter: String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, "").length === 1 ? String($("lobbyRequiredLetters")?.value || "").toLowerCase().replace(/[^a-z]/g, "") : "",
    difficulty: $("lobbyDifficulty")?.value || "any"
  };
}

function fillLobbyRules(rules = {}) {
  $("lobbyPlayStyle").value = rules.style || "classic";
  $("lobbyMinLength").value = String(rules.min_length || 2);
  $("lobbyMaxLength").value = String(rules.max_length || 0);
  $("lobbyForbidden").value = rules.forbidden_letters || "";
  $("lobbyRequiredLetters").value = rules.required_letters || rules.required_letter || "";
  $("lobbyRequiredMode").value = rules.required_mode || "any";
  $("lobbyDifficulty").value = rules.difficulty || "any";
}

async function saveLobbyRules() {
  if (!state.room || state.room.status !== "lobby" || state.room.host_id !== playerId) return;
  const button = $("saveLobbyRules");
  button.disabled = true;
  $("lobbyRulesNotice").textContent = "設定を同期しています…";
  try {
    await rpc("wc2_set_rules", {
      p_id: state.room.id,
      p_pid: playerId,
      p_rules: getLobbyRulesDraft()
    });
    const updated = await rpc("wc2_get", { p_id: state.room.id });
    state.room = updated;
    renderAll();
    $("lobbyRulesNotice").textContent = "設定を全員に反映しました。";
  } catch (error) {
    $("lobbyRulesNotice").textContent = error.message || "設定を保存できませんでした。";
  } finally {
    button.disabled = false;
  }
}

function describeRoomRules(rules = {}) {
  const styleNames = { classic: "CLASSIC", speed: "SPEED", long_word: "LONG WORD", restriction: "RESTRICTION", alphabet: "ALPHABET", special_challenge: "SPECIAL CHALLENGE" };
  const parts = [styleNames[rules.style] || "CLASSIC", `最低${Number(rules.min_length || 2)}文字`];
  if (Number(rules.max_length || 0) > 0) parts.push(`最高${rules.max_length}文字`);
  if (rules.forbidden_letters) parts.push(`禁止：${String(rules.forbidden_letters).toUpperCase()}`);
  if (rules.required_letters || rules.required_letter) parts.push(`必須：${String(rules.required_letters || rules.required_letter).toUpperCase()}（${rules.required_mode === "all" ? "すべて" : "いずれか"}）`);
  if (rules.difficulty === "common") parts.push("一般的な単語のみ");
  return parts.join(" / ");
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
  stopRoomPresence();
  if (state.timers.roomPoller) clearInterval(state.timers.roomPoller);
  if (state.timers.timerTicker) clearInterval(state.timers.timerTicker);
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  if (state.timers.turnNotice) clearTimeout(state.timers.turnNotice);
  if (state.timers.turnEffect) clearTimeout(state.timers.turnEffect);
  if (state.timers.successEffect) clearTimeout(state.timers.successEffect);
  state.timers.turnNotice = null;
  state.timers.turnEffect = null;
  state.timers.successEffect = null;
  $("turnStatus")?.classList.remove("turn-changed");
  document.querySelector(".play-card")?.classList.remove("word-accepted");
  $("turnNotification")?.classList.remove("visible");
  state.timers.roomPoller = null;
  state.timers.timerTicker = null;
  state.timers.chatPoller = null;
  state.timers.roomPollMode = "normal";
}

// ==========================================
// 3. 画面・UI制御
// ==========================================
const SCREEN_ROUTES = {
  homeScreen: "home",
  onlineSetupScreen: "online",
  profileScreen: "profile",
  rankingsScreen: "rankings",
  lobbyScreen: "lobby",
  gameScreen: "game",
  resultScreen: "result",
  challengeSetupScreen: "challenge",
  challengeGameScreen: "challenge-play",
  challengeResultScreen: "challenge-result"
};
const ROUTE_SCREENS = Object.fromEntries(Object.entries(SCREEN_ROUTES).map(([screen, route]) => [route, screen]));

function routeUrl(screenId) {
  const route = SCREEN_ROUTES[screenId] || "home";
  return `${location.pathname}${location.search}#${route}`;
}
function showScreen(targetId, options = {}) {
  const targetAlreadyActive = $(targetId)?.classList.contains("active");
  if (targetId !== "profileScreen" && !targetAlreadyActive) state.profileEpoch += 1;
  for (const id of SCREENS) {
    $(id)?.classList.toggle("active", id === targetId);
  }
  const route = SCREEN_ROUTES[targetId];
  if (route && options.updateHistory !== false && location.hash !== `#${route}`) {
    const method = options.replaceHistory ? "replaceState" : "pushState";
    history[method]({ wcScreen: targetId }, "", routeUrl(targetId));
  }
  // 同じ画面の再同期ではスクロール位置を維持する。画面遷移時だけ先頭へ戻す。
  if (!targetAlreadyActive) {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    window.scrollTo({ top: 0, behavior: (reduceMotion || window.matchMedia?.("(pointer: coarse)").matches) ? "auto" : "smooth" });
  }
}
function restoreScreenFromUrl() {
  const hashRoute = decodeURIComponent(location.hash.replace(/^#/, "")).toLowerCase();
  const pathRoute = location.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase();
  const targetId = ROUTE_SCREENS[hashRoute] || ROUTE_SCREENS[pathRoute] || "homeScreen";
  if (targetId === "homeScreen" && state.room) {
    handleLeaveRoom();
    if (state.room) {
      const current = SCREENS.find(id => $(id)?.classList.contains("active")) || "gameScreen";
      history.pushState({ wcScreen: current }, "", routeUrl(current));
    }
    return;
  }
  showScreen(targetId, { updateHistory: false });
  window.dispatchEvent(new CustomEvent("wc-screen-restore", { detail: { screenId: targetId } }));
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
  updateChatComposer();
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

function handleNetworkOffline() {
  document.body.classList.add("network-offline");
  setConnectionStatus("オフライン", true);
  if (state.room) {
    const target = state.room.status === "lobby" ? "lobbyMessage" : "wordMessage";
    setNotice(target, "インターネット接続が切れています。再接続を待っています…", "bad");
  }
}

async function handleNetworkOnline() {
  if (!state.connected) return;
  document.body.classList.remove("network-offline");
  setConnectionStatus("再接続中…");
  if (state.room) {
    startRoomPresence();
    await pollRoomState();
    if (state.room) startSocialPolling();
  } else {
    setConnectionStatus("オンライン");
  }
}

// ==========================================
// 4. 起動・Supabase接続
// ==========================================
async function initApp() {
  applyTheme(localStorage.getItem("wc_theme") || "light");

  const savedName = localStorage.getItem("wc_player_name");
  if (savedName && $("player")) {
    $("player").value = savedName;
  }

  bindEvents();

  try {
    setConnectionStatus("接続中...");
    await connectSupabase();
    state.accountUser = await getAuthUser();
    state.connected = true;
    // 認証が完了した時点で接続表示を更新し、プロフィールDBの応答待ちで
    // ホーム画面全体が「接続中」のまま固まらないようにする。
    $("create").disabled = false;
    $("join").disabled = false;
    document.body.classList.remove("network-offline");
    setConnectionStatus("オンライン");
    updateAccountStatus();
    try {
      await Promise.race([
        syncProfileName(state.accountUser),
        new Promise((_, reject) => setTimeout(() => reject(new Error("プロフィール同期タイムアウト")), 5000))
      ]);
    } catch (profileError) {
      console.warn("Profile sync skipped:", profileError.message);
    }
    await restoreRoomSession();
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

function normalizeRoomCode(value) {
  return Array.from(String(value || "").normalize("NFC").toUpperCase()
    .replace(/[^A-Z0-9０-９\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〆ヵヶ]/gu, ""))
    .slice(0, 30).join("");
}

function isValidRoomCode(code) {
  const length = Array.from(code).length;
  return length >= 4 && length <= 30 &&
    /^[A-Z0-9０-９\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〆ヵヶ]+$/u.test(code);
}

async function handleCreateRoom() {
  if (!state.connected || state.roomActionInFlight || state.room) return;
  state.roomActionInFlight = true;
  $("create").disabled = true;
  $("join").disabled = true;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");

  try {
    const code = normalizeRoomCode($("createRoomCode").value);
    if (!isValidRoomCode(code)) {
      throw new Error("ルームコードは、ひらがな・カタカナ・漢字・英字・数字を使って4〜30文字で設定してください（記号・空白は使えません）。");
    }
    $("createRoomCode").value = code;
    const roomData = await rpc("wc2_create", {
      p_id: code,
      p_pid: playerId,
      p_mode: $("mode").value,
      p_seconds: Number($("limit").value),
      p_max: 10,
      p_name: name
    });
    const customRules = getCustomRulesDraft();
    await rpc("wc2_set_rules", { p_id: code, p_pid: playerId, p_rules: customRules });
    const configuredRoom = await rpc("wc2_get", { p_id: code });
    enterRoom(configuredRoom);
  } catch (error) {
    setEntryError(`ルーム作成エラー：${error.message}`);
  } finally {
    state.roomActionInFlight = false;
    $("create").disabled = !state.connected || Boolean(state.room);
    $("join").disabled = !state.connected || Boolean(state.room);
  }
}

async function handleJoinRoom() {
  if (!state.connected || state.roomActionInFlight || state.room) return;
  state.roomActionInFlight = true;
  $("create").disabled = true;
  $("join").disabled = true;
  const name = getPlayerName();
  localStorage.setItem("wc_player_name", name);
  setEntryError("");

  try {
    const code = normalizeRoomCode($("roomcode").value);
    if (!isValidRoomCode(code)) {
      throw new Error("ルームコードは4〜30文字で入力してください（ひらがな・カタカナ・漢字・英字・数字）。");
    }
    $("roomcode").value = code;
    await rpc("wc2_join", {
      p_id: code,
      p_pid: playerId,
      p_name: name
    });
    const roomData = await rpc("wc2_get", { p_id: code });
    enterRoom(roomData);
  } catch (error) {
    setEntryError(`参加エラー：${error.message}`);
  } finally {
    state.roomActionInFlight = false;
    $("create").disabled = !state.connected || Boolean(state.room);
    $("join").disabled = !state.connected || Boolean(state.room);
  }
}

async function restoreRoomSession() {
  const savedRoomCode = localStorage.getItem("wc_active_room");
  if (!savedRoomCode || !state.connected) return;
  try {
    const roomData = await rpc("wc2_get", { p_id: savedRoomCode });
    enterRoom(roomData);
    setEntryError("前回のオンライン対戦ルームに再接続しました。");
  } catch (error) {
    localStorage.removeItem("wc_active_room");
  }
}

function enterRoom(roomData) {
  state.socialEpoch += 1;
  state.room = roomData;
  state.specialChallengeTurnKey = null;
  state.specialChallengeStep = "type";
  state.specialChallengeType = "";
  state.specialChallengeValue = "";
  state.specialChallengeSending = false;
  state.chatSending = false;
  state.reactionSending = false;
  $("chatInput").disabled = false;
  $("chatForm")?.removeAttribute("aria-busy");
  const chatSendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (chatSendButton) chatSendButton.disabled = false;
  $("reactionBar")?.removeAttribute("aria-busy");
  $("reactionBar")?.querySelectorAll("button").forEach(button => { button.disabled = false; });
  $("wordArea")?.removeAttribute("aria-busy");
  // 新しいルームではプレイヤー一覧を初期表示に戻す。
  $("gamePlayersCard")?.classList.remove("hidden");
  $("gameLayout")?.classList.remove("players-collapsed");
  $("togglePlayers")?.setAttribute("aria-pressed", "true");
  if ($("togglePlayers")) $("togglePlayers").textContent = "プレイヤーを隠す (P)";
  $("create").disabled = true;
  $("join").disabled = true;
  state.pollInFlight = false;
  localStorage.setItem("wc_active_room", roomData.id);
  state.usedLemmas = new Set(roomData?.game_state?.usedWords || []);
  stopAllTimers();

  renderAll();
  syncScreenWithRoomStatus();

  if (roomData.status !== "finished") {
    startRoomPresence();
    state.timers.roomPoller = setInterval(pollRoomState, NORMAL_ROOM_POLL_INTERVAL_MS);
    state.timers.timerTicker = setInterval(renderCountdownTimer, TIMER_TICK_INTERVAL_MS);
    startSocialPolling();
  }

  $("chatToggle")?.classList.toggle("hidden", roomData.status === "finished");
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
  // 遅い通信によるポーリングの重複と、退出後の古い応答による画面復帰を防ぐ。
  if (!state.room || !state.connected || state.pollInFlight) return;
  const roomCode = state.room.id;
  const pollEpoch = state.socialEpoch;
  state.pollInFlight = true;
  try {
    let latest = await rpc("wc2_get", { p_id: roomCode });
    // 同じルームコードへ再接続した場合も、前の通信応答を採用しない。
    if (!state.room || state.room.id !== roomCode || state.socialEpoch !== pollEpoch) return;

    // 時間切れ判定
    const deadline = Number(latest.game_state?.deadline || 0);
    const matchDeadline = Number(latest.game_state?.matchDeadline || 0);
    const selectingChallenge = latest.game_state?.customRules?.style === "special_challenge"
      && latest.game_state?.specialChallenge?.phase === "selecting";
    const turnExpired = !selectingChallenge && deadline > 0 && deadline <= Date.now();
    const matchExpired = latest.mode === "score" && matchDeadline > 0 && matchDeadline <= Date.now();
    if (latest.status === "playing" && (turnExpired || matchExpired)) {
      latest = await rpc("wc2_timeout", { p_id: roomCode });
      if (!state.room || state.room.id !== roomCode || state.socialEpoch !== pollEpoch) return;
    }

    const recoveredFromSyncError = state.syncFailures > 0;
    state.syncFailures = 0;
    if (recoveredFromSyncError && state.timers.roomPoller && state.room?.status !== "finished") {
      clearInterval(state.timers.roomPoller);
      state.timers.roomPollMode = "normal";
      state.timers.roomPoller = setInterval(pollRoomState, NORMAL_ROOM_POLL_INTERVAL_MS);
    }
    setConnectionStatus("オンライン");
    const prevWord = state.room.game_state?.lastWord;
    const previousTurnPlayer = getCurrentPlayer()?.id;
    state.room = latest;

    const newWord = state.room.game_state?.lastWord;
    if (newWord && newWord !== prevWord) {
      state.usedLemmas.add(newWord.toLowerCase());
      triggerWordAcceptedEffect();
    }

    renderAll();
    syncScreenWithRoomStatus();
    const nextTurnPlayer = getCurrentPlayer()?.id;
    if (state.room.status === "playing" && nextTurnPlayer !== previousTurnPlayer) triggerTurnChangeEffect();
    if (state.room.status === "playing" && nextTurnPlayer === playerId && previousTurnPlayer !== playerId) {
      $("wordInput")?.focus({ preventScroll: true });
      const toast = $("turnNotification");
      if (toast) {
        toast.classList.remove("visible");
        void toast.offsetWidth;
        toast.classList.add("visible");
        clearTimeout(state.timers.turnNotice);
        state.timers.turnNotice = window.setTimeout(() => toast.classList.remove("visible"), 2600);
      }
    }
    if (state.room.status === "finished") {
      stopAllTimers();
      $("chatToggle")?.classList.add("hidden");
    }
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === pollEpoch) {
      state.syncFailures += 1;
      if (state.timers.roomPoller && navigator.onLine) {
        clearInterval(state.timers.roomPoller);
        const retryDelay = Math.min(8000, NORMAL_ROOM_POLL_INTERVAL_MS * (2 ** Math.min(state.syncFailures - 1, 3)));
        state.timers.roomPollMode = "normal";
        state.timers.roomPoller = setInterval(pollRoomState, retryDelay);
      }
      setConnectionStatus(navigator.onLine ? "同期エラー・再試行中" : "オフライン", true);
      const noticeTarget = state.room.status === "lobby" ? "lobbyMessage" : "wordMessage";
      const retryHint = state.syncFailures >= 3 ? "通信を確認しています。復帰すると自動で同期します。" : "自動で再試行します。";
      setNotice(noticeTarget, `同期に失敗しました。 ${retryHint}`, "bad");
    }
  } finally {
    if (state.socialEpoch === pollEpoch) state.pollInFlight = false;
  }
}

// ==========================================
// 6. 画面描画（ロビー・ゲーム・リザルト）
// ==========================================
function triggerTurnChangeEffect() {
  const banner = $("turnStatus");
  if (!banner) return;
  banner.classList.remove("turn-changed");
  void banner.offsetWidth;
  banner.classList.add("turn-changed");
  clearTimeout(state.timers.turnEffect);
  state.timers.turnEffect = window.setTimeout(() => banner.classList.remove("turn-changed"), 850);
}

function triggerWordAcceptedEffect() {
  const card = document.querySelector(".play-card");
  if (!card) return;
  card.classList.remove("word-accepted");
  void card.offsetWidth;
  card.classList.add("word-accepted");
  clearTimeout(state.timers.successEffect);
  state.timers.successEffect = window.setTimeout(() => card.classList.remove("word-accepted"), 700);
}

function renderPlayerRow(player, index, inGame = false) {
  const isCurrent = inGame && index === state.room.game_state?.turnIndex;
  const isOut = player.alive === false;
  const isHost = player.id === state.room.host_id;
  const isSelf = player.id === playerId;
  const score = Number(player.score || 0);
  const scoreRank = inGame && state.room.mode === "score"
    ? [...getPlayers()].sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).findIndex(item => item.id === player.id) + 1
    : null;
  const statusText = isOut ? "脱落" : isCurrent ? "回答中" : inGame ? "待機中" : "参加中";
  const isOnline = state.onlinePlayerIds.has(player.id);
  const connectionText = state.presenceStatus === "connected" ? (isOnline ? "接続中" : "応答なし") : "接続状態確認中";

  return `
    <div class="player-row ${isCurrent ? "current" : ""} ${isOut ? "dead" : ""} ${isSelf ? "self-player" : ""}">
      <span class="player-main">
        <span class="player-name">
          ${escapeHtml(player.name)}
          ${isHost ? '<span class="host-tag">HOST</span>' : ""}
          ${isSelf ? '<span class="self-tag">YOU</span>' : ""}
        </span>
        <span class="player-status">${statusText}<span class="player-connection ${state.presenceStatus === "connected" ? (isOnline ? "online" : "offline") : "unknown"}"><i></i>${connectionText}</span></span>
      </span>
      <span class="player-meta">
        ${scoreRank ? `<b class="player-rank">${scoreRank}位</b>` : ""}
        ${state.room.mode === "score" && inGame ? `<b class="player-score">${score.toLocaleString("ja-JP")} pt</b>` : ""}
        ${!inGame ? (isHost ? "ホスト" : "参加者") : ""}
      </span>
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
  const roomRules = room.game_state?.customRules || {};
  const rulesSummary = $("lobbyRulesSummary");
  if (rulesSummary) rulesSummary.textContent = describeRoomRules(roomRules);
  const editor = $("lobbyRuleEditor");
  if (editor) {
    editor.classList.toggle("host-can-edit", isHost && room.status === "lobby");
    editor.querySelectorAll("input,select,button").forEach(node => { node.disabled = !isHost || room.status !== "lobby"; });
    if (!editor.dataset.initialized || !editor.open) {
      fillLobbyRules(roomRules);
      editor.dataset.initialized = "true";
    }
    editor.classList.toggle("hidden", room.status !== "lobby");
  }
  $("playerCount").textContent = `${list.length}/${room.max_players} PLAYERS`;
  $("lobbyPlayers").innerHTML = list.map((p, i) => renderPlayerRow(p, i, false)).join("");

  $("start").disabled = !isHost || list.length < 2 || room.status !== "lobby" || state.startInFlight;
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
  const matchTimerBox = $("matchTimerBox");
  if (matchTimerBox) matchTimerBox.classList.toggle("hidden", room.mode !== "score");
  renderMultiHistory();
  if (room.status === "finished" && room.game_state?.matchEndReason === "time_limit") {
    $("finishedMessage").textContent = "3分間の試合時間が終了しました。";
  } else if (room.status === "finished") {
    $("finishedMessage").textContent = "対戦が終了しました。";
  }

  const currentPlayer = getCurrentPlayer();
  const specialChallengeState = room.game_state?.specialChallenge || {};
  const specialChallengeSelecting = room.status === "playing" && room.game_state?.customRules?.style === "special_challenge" && specialChallengeState.phase === "selecting";
  renderSpecialChallengeController(room, currentPlayer);
  const specialChallengePanel = $("specialChallengeLive");
  const specialChallengeActive = room.status === "playing" && room.game_state?.customRules?.style === "special_challenge" && specialChallengeState.phase === "answering";
  specialChallengePanel?.classList.toggle("hidden", !specialChallengeActive);
  if (specialChallengeActive) {
    const active = specialChallengeState.active || null;
    $("specialChallengeTurn").textContent = "TURN " + (room.game_state?.turnCount || 1);
    $("specialChallengeTitle").textContent = specialChallengeTitle(active);
    $("specialChallengeDescription").textContent = specialChallengeDescription(active);
    $("specialChallengeLive").querySelector("small:last-child").textContent = active ? "この制限は今回の回答者に適用されます。" : "制限の提出がなかったため、今回は制限なしです。";
  }
  const turnStatus = $("turnStatus");
  if (turnStatus) {
    const myTurn = isMyTurn();
    const active = room.status === "playing";
    turnStatus.classList.toggle("my-turn", active && myTurn);
    turnStatus.classList.toggle("waiting-turn", active && !myTurn);
    $("turnStatusTitle").textContent = !active
      ? (room.status === "finished" ? "対戦終了" : "ゲーム準備中")
      : specialChallengeSelecting && myTurn ? "制限の決定中です"
      : myTurn ? "あなたの番です！" : `${currentPlayer?.name || "他のプレイヤー"} のターン`;
    const alivePlayers = list.filter(player => player.alive !== false);
    const currentIndex = alivePlayers.findIndex(player => player.id === currentPlayer?.id);
    const nextNames = currentIndex >= 0 && alivePlayers.length > 1
      ? Array.from({ length: Math.min(3, alivePlayers.length - 1) }, (_, index) =>
          alivePlayers[(currentIndex + index + 1) % alivePlayers.length]?.name
        ).filter(Boolean)
      : [];
    const queueNode = $("turnQueuePlayers");
    if (queueNode) {
      queueNode.textContent = active && nextNames.length
        ? nextNames.join("  →  ")
        : active ? "次のプレイヤーを待っています" : "対戦開始後に表示されます";
    }
    $("turnStatusDetail").textContent = !active
      ? (room.status === "finished" ? "最終結果を確認しましょう。" : "ゲーム開始を待っています。")
      : specialChallengeSelecting && myTurn ? "ほかのプレイヤーが制限を選んでいます。"
      : myTurn ? (nextNames.length ? `回答してください。次は ${nextNames[0]} です。` : "制限時間内に英単語を入力してください。")
      : (nextNames.length ? `次の順番：${nextNames.join(" → ")}` : "次のターンに備えて、次の単語を考えてみましょう。");
  }

  const lastWord = room.game_state?.lastWord || "";
  if (state.lastRenderedWord !== null && state.lastRenderedWord !== lastWord && lastWord) {
    const wordCard = $("lastWord");
    wordCard?.classList.remove("word-updated");
    requestAnimationFrame(() => wordCard?.classList.add("word-updated"));
    window.setTimeout(() => wordCard?.classList.remove("word-updated"), 750);
  }
  state.lastRenderedWord = lastWord;
  $("lastWordFront").textContent = lastWord || "START";
  $("speakWordBtn")?.classList.toggle("hidden", !lastWord);
  if (state.meaningWord !== lastWord) {
    state.meaningWord = lastWord;
    state.meaningVisible = false;
    $("lastWord").classList.remove("is-flipped");
    $("lastWordBack").textContent = "意味を表示";
  }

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

  const canInput = isMyTurn() && !state.busy && !specialChallengeSelecting;
  $("submitWord").disabled = !canInput;
  $("wordInput").disabled = !canInput;

  if (room.status === "playing") {
    if (specialChallengeSelecting && isMyTurn()) {
      setNotice("wordMessage", "制限の抽選が終わるまで入力できません。");
    } else if (!isMyTurn()) {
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

function renderMultiHistory() {
  const container = $("multiHistory");
  if (!container || !state.room) return;
  const history = state.room.game_state?.wordHistory || [];
  if (!history.length) {
    container.innerHTML = '<span class="restriction-empty">まだ単語はありません</span>';
    return;
  }
  container.innerHTML = [...history].slice(-30).reverse().map((item) => {
    const rarity = item.rarity === "ultra_rare" ? "ULTRA RARE" :
      item.rarity === "rare" ? "RARE" : item.rarity === "common" ? "COMMON" : "";
    const combo = Number(item.combo || 0);
    return `<article class="history-word-card">
      <div class="history-word-main"><strong>${escapeHtml(item.word)}</strong><span>${escapeHtml(item.playerName || "Player")}</span></div>
      <div class="history-word-meta"><span>${Number(item.points || 0)} pt</span>${rarity ? `<span>${rarity}</span>` : ""}${combo > 1 ? `<span>${combo} COMBO</span>` : ""}</div>
    </article>`;
  }).join("");
}

function renderResultScreen(list) {
  const isSurvival = state.room.mode === "survival";
  const sorted = isSurvival
    ? [...list].sort((a, b) => Number(a.alive === false) - Number(b.alive === false))
    : [...list].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));

  const winner = sorted[0];
  if (isSurvival) {
    $("resultSummary").textContent = winner && winner.alive !== false
      ? `勝者：${winner.name}`
      : "勝者なし";
  } else {
    const topScore = Number(winner?.score || 0);
    const topPlayers = sorted.filter((p) => Number(p.score || 0) === topScore);
    const topNames = topPlayers.map((p) => p.name).join("・");
    $("resultSummary").textContent = topPlayers.length > 1
      ? `引き分け：${topNames}（${topScore} pt）`
      : `最高得点：${topNames || "—"}（${topScore} pt）`;
  }

  let previousScore = null;
  let previousRank = 0;
  $("resultPlayers").innerHTML = sorted.map((p, i) => {
    let rank;
    if (isSurvival) {
      rank = p.alive === false ? "OUT" : "1位";
    } else {
      const score = Number(p.score || 0);
      if (score !== previousScore) previousRank = i + 1;
      previousScore = score;
      rank = `${previousRank}位`;
    }
    const badge = isSurvival
      ? (p.alive === false ? "OUT" : "WINNER")
      : `${Number(p.score || 0)} pt`;
    return `
      <div class="player-row">
        <span class="player-name">${rank} ${escapeHtml(p.name)}${p.id === playerId ? "（あなた）" : ""}</span>
        <span class="player-meta">${badge}</span>
      </div>
    `;
  }).join("");

  const wordHistory = state.room.game_state?.wordHistory || [];
  const uniquePlayers = new Set(wordHistory.map(item => item.playerId || item.player_id || item.playerName).filter(Boolean));
  const longest = wordHistory.reduce((best, item) => String(item.word || "").length > String(best?.word || "").length ? item : best, null);
  const insights = $("resultInsights");
  if (insights) {
    const cards = [
      ["使用単語", `${wordHistory.length}語`],
      ["参加プレイヤー", `${uniquePlayers.size || list.length}人`],
      ["最長単語", longest?.word || "—"],
      ["ゲームモード", isSurvival ? "SURVIVAL" : "SCORE"]
    ];
    insights.innerHTML = cards.map(([label, value]) => `<div class="result-insight"><small>${label}</small><strong>${escapeHtml(value)}</strong></div>`).join("");
  }

  // 対戦終了後も、今回の単語履歴を結果画面から確認できるようにする。
  const historyEl = $("resultWordHistory");
  if (historyEl) {
    if (!wordHistory.length) {
      historyEl.innerHTML = '<p class="restriction-empty">この対戦で使われた単語はありません。</p>';
    } else {
      historyEl.innerHTML = [...wordHistory].reverse().map((item, index) => {
        const rarity = item.rarity === "ultra_rare" ? "ULTRA RARE" :
          item.rarity === "rare" ? "RARE" : item.rarity === "common" ? "COMMON" : "";
        return `<article class="result-word-row">
          <span class="result-word-index">${wordHistory.length - index}</span>
          <div class="result-word-main"><strong>${escapeHtml(item.word)}</strong><small>${escapeHtml(item.playerName || "Player")}</small></div>
          <span class="result-word-points">${Number(item.points || 0)} pt${rarity ? `<small>${rarity}</small>` : ""}</span>
        </article>`;
      }).join("");
    }
  }
}

function renderCountdownTimer() {
  const timerEl = $("timer");
  if (!timerEl) return;

  if (!state.room || state.room.status !== "playing") {
    timerEl.textContent = state.room?.status === "finished" ? "END" : "--";
    timerEl.classList.remove("urgent");
    const matchTimerEl = $("matchTimer");
    if (matchTimerEl) {
      matchTimerEl.textContent = state.room?.status === "finished" && state.room.mode === "score" ? "END" : "--:--";
      matchTimerEl.classList.remove("urgent");
    }
    return;
  }

  const deadline = Number(state.room.game_state?.deadline || 0);
  const secondsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  timerEl.textContent = secondsLeft;
  timerEl.classList.toggle("urgent", secondsLeft <= 5);

  // 締切直前だけ同期頻度を上げ、時間切れ判定の待ち時間を短縮する。
  const matchDeadlineForPolling = Number(state.room.game_state?.matchDeadline || 0);
  const matchSecondsForPolling = state.room.mode === "score" && matchDeadlineForPolling
    ? Math.max(0, Math.ceil((matchDeadlineForPolling - Date.now()) / 1000))
    : Infinity;
  const urgentWindow = Math.min(secondsLeft, matchSecondsForPolling) <= 5;
  const nextPollMode = urgentWindow ? "urgent" : "normal";
  if (state.timers.roomPoller && state.timers.roomPollMode !== nextPollMode) {
    clearInterval(state.timers.roomPoller);
    state.timers.roomPollMode = nextPollMode;
    state.timers.roomPoller = setInterval(pollRoomState, urgentWindow ? URGENT_ROOM_POLL_INTERVAL_MS : NORMAL_ROOM_POLL_INTERVAL_MS);
  }

  const matchTimerEl = $("matchTimer");
  if (matchTimerEl) {
    const matchDeadline = Number(state.room.game_state?.matchDeadline || 0);
    if (state.room.mode !== "score" || !matchDeadline) {
      matchTimerEl.textContent = "--:--";
      matchTimerEl.classList.remove("urgent");
    } else {
      const totalSeconds = Math.max(0, Math.ceil((matchDeadline - Date.now()) / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      matchTimerEl.textContent = `${minutes}:${String(seconds).padStart(2, "0")}`;
      matchTimerEl.classList.toggle("urgent", totalSeconds <= 15);
    }
  }
}

async function toggleLastWordMeaning() {
  const word = state.room?.game_state?.lastWord || "";
  const card = $("lastWord");
  const back = $("lastWordBack");
  if (!word || !card || !back) return;
  if (card.classList.contains("is-flipped")) {
    card.classList.remove("is-flipped");
    return;
  }
  back.textContent = "意味を検索しています…";
  card.classList.add("is-flipped");
  const requestedWord = word;
  try {
    const entry = await lookupDictionaryWord(word);
    if (state.room?.game_state?.lastWord !== requestedWord || !card.classList.contains("is-flipped")) return;
    let japanese = entry.japanese;
    if (!japanese) japanese = await lookupJapaneseMeaning(word, entry);
    if (state.room?.game_state?.lastWord !== requestedWord || !card.classList.contains("is-flipped")) return;
    const partNamesJa = {
      noun: "名詞",
      verb: "動詞",
      adjective: "形容詞",
      adverb: "副詞",
      pronoun: "代名詞",
      preposition: "前置詞",
      conjunction: "接続詞",
      interjection: "感嘆詞",
      determiner: "限定詞",
      article: "冠詞",
      numeral: "数詞",
      "proper noun": "固有名詞",
      "auxiliary verb": "助動詞",
      particle: "助詞"
    };
    const partsJa = [...new Set((entry.parts || []).map(part => partNamesJa[String(part).toLowerCase()]).filter(Boolean))];
    const pos = partsJa.length ? `（${partsJa.join("・")}）` : "";
    back.textContent = (japanese || (entry.definitions?.[0] ? "英語の説明：" + entry.definitions[0] : "日本語訳を取得できませんでした")) + pos;
  } catch (error) {
    if (state.room?.game_state?.lastWord === requestedWord && card.classList.contains("is-flipped")) {
      back.textContent = error.message || "意味を取得できませんでした。";
    }
  }
}

// ==========================================
// 7. ゲーム進行（開始・単語送信・退出）
// ==========================================
async function handleStartGame() {
  if (!state.room || state.startInFlight || state.room.status !== "lobby") return;
  state.startInFlight = true;
  const startingRoomCode = state.room.id;
  const startingEpoch = state.socialEpoch;
  $("start").disabled = true;

  try {
    state.usedLemmas.clear();
    const startedRoom = await rpc("wc2_start", {
      p_id: startingRoomCode,
      p_pid: playerId
    });
    if (!state.room || state.room.id !== startingRoomCode || state.socialEpoch !== startingEpoch) return;
    state.room = startedRoom;
    renderAll();
    showScreen("gameScreen");
    if (isMyTurn()) $("wordInput")?.focus({ preventScroll: true });
  } catch (error) {
    if (state.room?.id === startingRoomCode && state.socialEpoch === startingEpoch) setNotice("lobbyMessage", `開始できません：${error.message}`, "bad");
  } finally {
    if (state.socialEpoch === startingEpoch) state.startInFlight = false;
    if (state.room?.id === startingRoomCode && state.socialEpoch === startingEpoch) renderAll();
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

  const submittingRoomCode = state.room.id;
  const submittingEpoch = state.socialEpoch;
  state.busy = true;
  $("wordArea")?.setAttribute("aria-busy", "true");
  $("submitWord").disabled = true;
  $("wordInput").disabled = true;
  setNotice("wordMessage", "サーバーで単語を判定しています…");

  let resultMessage = "";
  let resultKind = "";
  try {
    // 有効性・重複・原形・得点はサーバー側で確定する。外部辞書APIを待たず即送信。
    const updatedRoom = await rpc("wc2_word", {
      p_id: submittingRoomCode,
      p_pid: playerId,
      p_word: rawInput
    });
    if (!state.room || state.room.id !== submittingRoomCode || state.socialEpoch !== submittingEpoch) return;
    state.room = updatedRoom;
    state.usedLemmas.add(rawInput);
    triggerWordAcceptedEffect();
    $("wordInput").value = "";
    resultMessage = `正解！ ${rawInput}`;
    resultKind = "good";
  } catch (error) {
    resultMessage = error.message || "送信に失敗しました。";
    resultKind = "bad";
  } finally {
    if (state.socialEpoch !== submittingEpoch) return;
    state.busy = false;
    $("wordArea")?.removeAttribute("aria-busy");
    if (!state.room || state.room.id !== submittingRoomCode) return;
    renderAll();
    if (resultMessage) setNotice("wordMessage", resultMessage, resultKind);
    if (isMyTurn()) $("wordInput")?.focus({ preventScroll: true });
  }
}
function handleLeaveRoom() {
  if (state.room?.status === "playing") {
    if (!confirm("ゲーム中です。ホームに戻りますか？")) return;
  }
  stopAllTimers();
  clearTimeout(state.timers.turnNotice);
  $("turnNotification")?.classList.remove("visible");
  state.socialEpoch += 1;
  localStorage.removeItem("wc_active_room");
  state.room = null;
  state.pollInFlight = false;
  state.busy = false;
  state.startInFlight = false;
  state.roomActionInFlight = false;
  state.chatSending = false;
  state.reactionSending = false;
  $("chatInput").disabled = false;
  $("chatForm")?.removeAttribute("aria-busy");
  const chatSendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (chatSendButton) chatSendButton.disabled = false;
  $("reactionBar")?.removeAttribute("aria-busy");
  $("reactionBar")?.querySelectorAll("button").forEach(button => { button.disabled = false; });
  $("wordArea")?.removeAttribute("aria-busy");
  $("create").disabled = !state.connected;
  $("join").disabled = !state.connected;
  state.usedLemmas.clear();
  $("chatToggle")?.classList.add("hidden");
  closeChatDrawer();
  setEntryError("");
  showScreen("homeScreen");
}

// ==========================================
// 8. ルーム内オンライン状態（Supabase Realtime Presence）
// ==========================================
function stopRoomPresence() {
  const channel = state.presenceChannel;
  state.presenceChannel = null;
  state.onlinePlayerIds = new Set();
  state.presenceStatus = "unknown";
  if (channel) {
    try {
      getSupabaseClient()?.removeChannel(channel);
    } catch (error) {
      console.warn("Presence cleanup warning:", error.message);
    }
  }
}

function startRoomPresence() {
  stopRoomPresence();
  const client = getSupabaseClient();
  const roomCode = state.room?.id;
  const epoch = state.socialEpoch;
  if (!client || !roomCode || state.room?.status === "finished") return;

  const channel = client.channel(`wc-presence:${roomCode}`, {
    config: { presence: { key: playerId } }
  });
  state.presenceChannel = channel;

  channel.on("presence", { event: "sync" }, () => {
    if (state.presenceChannel !== channel || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    const presence = channel.presenceState();
    const online = new Set();
    for (const entries of Object.values(presence)) {
      for (const entry of entries) {
        if (entry?.playerId) online.add(entry.playerId);
      }
    }
    state.onlinePlayerIds = online;
    state.presenceStatus = "connected";
    state.lastPresenceSyncAt = Date.now();
    renderAll();
  });

  channel.subscribe(async status => {
    if (state.presenceChannel !== channel || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    if (status === "SUBSCRIBED") {
      try {
        await channel.track({
          playerId,
          playerName: getPlayerName(),
          onlineAt: new Date().toISOString()
        });
      } catch (error) {
        console.warn("Presence tracking warning:", error.message);
      }
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      state.lastPresenceSyncAt = 0;
      state.presenceStatus = "unknown";
      state.onlinePlayerIds = new Set();
      renderAll();
    }
  });
}

// ==========================================
// 9. チャット & リアクション機能
// ==========================================
function startSocialPolling() {
  if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
  state.lastChatId = null;
  state.lastMarkedChatId = null;
  state.lastReactionId = null;
  state.chatReadBy = [];
  state.chatUnreadCount = 0;
  renderChatUnread();

  const roomCode = state.room?.id;
  const epoch = state.socialEpoch;
  let syncInFlight = false;
  const syncSocial = async () => {
    if (syncInFlight || !state.room || state.room.id !== roomCode || state.socialEpoch !== epoch) return;
    syncInFlight = true;
    try {
      await Promise.all([fetchChatMessages(roomCode, epoch), fetchReactions(roomCode, epoch)]);
    } catch (error) {
      if (state.room?.id === roomCode && state.socialEpoch === epoch) {
        console.warn("Social sync warning:", error.message);
      }
    } finally {
      syncInFlight = false;
    }
  };

  syncSocial();
  state.timers.chatPoller = setInterval(syncSocial, CHAT_POLL_INTERVAL_MS);
}

function chatReadStorageKey(roomCode) {
  return `wc_chat_read_${roomCode}_${playerId}`;
}

function showChatNotification(item) {
  const toast = $("chatNotification");
  if (!toast || !item) return;
  toast.innerHTML = `<strong>${escapeHtml(item.player_name || "Player")}</strong><span>${escapeHtml(item.message)}</span>`;
  toast.classList.add("visible");
  clearTimeout(state.timers.chatNotice);
  state.timers.chatNotice = window.setTimeout(() => toast.classList.remove("visible"), 3600);
}

function renderChatUnread() {
  const badge = $("chatUnread");
  if (!badge) return;
  badge.textContent = state.chatUnreadCount > 99 ? "99+" : String(state.chatUnreadCount);
  badge.classList.toggle("hidden", state.chatUnreadCount <= 0);
  badge.classList.toggle("has-count", state.chatUnreadCount > 0);
  $("chatToggle")?.setAttribute("aria-label", state.chatUnreadCount > 0
    ? `チャットを開く。未読${state.chatUnreadCount}件`
    : "チャットを開く");
}

async function fetchChatReads(roomCode, epoch) {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("chat_reads")
    .select("player_id,player_name,last_read_at")
    .eq("room_code", roomCode);
  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return [];
  state.chatReadBy = data || [];
  return state.chatReadBy;
}

async function markChatRead(roomCode, epoch, newestMessage) {
  if (!roomCode || !newestMessage || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const readAt = new Date().toISOString();
  const { error } = await getSupabaseClient().from("chat_reads").upsert({
    room_code: roomCode,
    player_id: playerId,
    player_name: getPlayerName(),
    last_read_at: readAt
  }, { onConflict: "room_code,player_id" });
  if (error) throw error;
  localStorage.setItem(chatReadStorageKey(roomCode), readAt);
  state.lastMarkedChatId = newestMessage.id;
  state.chatUnreadCount = 0;
  renderChatUnread();
  await fetchChatReads(roomCode, epoch);
}

async function fetchChatMessages(roomCode, epoch) {
  if (!roomCode || !state.connected || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("chat_messages")
    .select("id,player_id,player_name,message,created_at")
    .eq("room_code", roomCode)
    .order("created_at", { ascending: true })
    .limit(100);

  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;

  const feed = $("chatFeed");
  const messages = data || [];
  const drawerOpen = $("chatDrawer")?.classList.contains("open");
  let lastReadAt = localStorage.getItem(chatReadStorageKey(roomCode));
  if (!lastReadAt && messages.length) {
    lastReadAt = messages[messages.length - 1].created_at;
    localStorage.setItem(chatReadStorageKey(roomCode), lastReadAt);
  }
  lastReadAt ||= new Date(0).toISOString();
  const previousUnreadCount = state.chatUnreadCount;
  state.chatUnreadCount = messages.filter(item =>
    item.player_id !== playerId && new Date(item.created_at).getTime() > new Date(lastReadAt).getTime()
  ).length;
  const newestMessage = messages[messages.length - 1];
  if (!drawerOpen && state.lastChatId && newestMessage?.id !== state.lastChatId && state.chatUnreadCount > previousUnreadCount && newestMessage?.player_id !== playerId) {
    showChatNotification(newestMessage);
  }
  if (newestMessage) state.lastChatId = newestMessage.id;
  renderChatUnread();

  if (!messages.length) {
    feed.innerHTML = '<p class="chat-empty">メッセージはまだありません。</p>';
    return;
  }

  if (drawerOpen && newestMessage.id !== state.lastMarkedChatId) {
    try {
      await markChatRead(roomCode, epoch, newestMessage);
    } catch (readError) {
      console.warn("Chat read receipt warning:", readError.message);
    }
  } else {
    await fetchChatReads(roomCode, epoch);
  }

  feed.innerHTML = messages.map((item) => {
    const timeStr = new Date(item.created_at).toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit"
    });
    const readCount = state.chatReadBy.filter(read =>
      read.player_id !== playerId && read.last_read_at && new Date(read.last_read_at) >= new Date(item.created_at)
    ).length;
    return `
      <article class="chat-message ${item.player_id === playerId ? "mine" : ""}">
        <div class="chat-author">${escapeHtml(item.player_name || "Player")}</div>
        <div class="chat-text">${escapeHtml(item.message)}</div>
        <div class="chat-time">${timeStr}${item.player_id === playerId && readCount ? ` · 既読 ${readCount}` : ""}</div>
      </article>
    `;
  }).join("");

  const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  if (wasNearBottom || !drawerOpen) feed.scrollTop = feed.scrollHeight;
}

async function fetchReactions(roomCode, epoch) {
  if (!roomCode || !state.connected || state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
  const client = getSupabaseClient();
  const { data, error } = await client
    .from("reactions")
    .select("id,player_id,player_name,emoji,created_at")
    .eq("room_code", roomCode)
    .order("created_at", { ascending: false })
    .limit(12);

  if (error) throw error;
  if (state.room?.id !== roomCode || state.socialEpoch !== epoch || !data?.length) return;

  const newest = data[0];
  if (state.lastReactionId && newest.id !== state.lastReactionId && newest.player_id !== playerId) {
    spawnReactionPopup(newest);
  }
  state.lastReactionId = newest.id;
}

function spawnReactionPopup(item) {
  const layer = $("reactionFloats");
  if (!layer) return;

  const drawerOpen = $("chatDrawer")?.classList.contains("open");
  const drawerWidth = drawerOpen ? Math.min(390, window.innerWidth) : 0;
  const visibleWidth = window.innerWidth - drawerWidth;
  if (visibleWidth < 150) return;

  const node = document.createElement("div");
  node.className = "reaction-pop";
  node.textContent = `${item.emoji} ${item.player_name || "Player"}`;
  const maxLeft = Math.max(12, visibleWidth - 190);
  const left = 12 + Math.random() * Math.max(0, maxLeft - 12);
  const top = 14 + Math.random() * Math.max(0, window.innerHeight * 0.76 - 70);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  layer.appendChild(node);
  window.setTimeout(() => node.remove(), 2300);
}

function openChatDrawer() {
  $("chatDrawer")?.classList.add("open");
  $("chatDrawer")?.setAttribute("aria-hidden", "false");
  $("chatToggle")?.setAttribute("aria-expanded", "true");
  $("chatInput")?.focus({ preventScroll: true });
  if (state.room) fetchChatMessages(state.room.id, state.socialEpoch).catch(error => console.warn("Chat open sync warning:", error.message));
}

function closeChatDrawer() {
  const drawer = $("chatDrawer");
  const shouldRestoreFocus = Boolean(drawer?.contains(document.activeElement));
  drawer?.classList.remove("open");
  drawer?.setAttribute("aria-hidden", "true");
  $("chatToggle")?.setAttribute("aria-expanded", "false");
  if (shouldRestoreFocus && !$("chatToggle")?.classList.contains("hidden")) $("chatToggle")?.focus({ preventScroll: true });
}

function updateChatComposer() {
  const input = $("chatInput");
  const counter = $("chatCharCount");
  const sendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (!input) return;
  const length = input.value.length;
  if (counter) {
    counter.textContent = `${length}/300`;
    counter.classList.toggle("near-limit", length >= 270);
  }
  if (sendButton) sendButton.disabled = !input.value.trim() || length > 300 || state.chatSending || !state.connected;
}

async function handleSendChat(event) {
  event.preventDefault();
  const message = $("chatInput").value.trim();
  if (!message || !state.room || !state.connected || state.chatSending) return;

  const roomCode = state.room.id;
  const epoch = state.socialEpoch;
  state.chatSending = true;
  $("chatInput").disabled = true;
  $("chatForm")?.setAttribute("aria-busy", "true");
  const sendButton = $("chatForm")?.querySelector('button[type="submit"]');
  if (sendButton) sendButton.disabled = true;
  const footnote = $("chatFootnote");
  if (footnote) footnote.textContent = "送信中…";

  try {
    await rpc("wc2_chat_send", { p_id: roomCode, p_message: message });
    if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    $("chatInput").value = "";
    updateChatComposer();
    try {
      await fetchChatMessages(roomCode, epoch);
    } catch (refreshError) {
      console.warn("Chat refresh warning:", refreshError.message);
    }
    if (footnote) footnote.textContent = "チャットでは個人情報を送らないでください。";
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      console.warn("Chat send error:", error.message);
      if (footnote) footnote.textContent = "送信できませんでした。接続を確認して再度お試しください。";
    }
  } finally {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      state.chatSending = false;
      $("chatForm")?.removeAttribute("aria-busy");
      $("chatInput").disabled = false;
      updateChatComposer();
      $("chatInput").focus({ preventScroll: true });
    }
  }
}

async function handleSendReaction(emoji) {
  if (!state.room || !state.connected || !ALLOWED_REACTIONS.includes(emoji) || state.reactionSending) return;

  const roomCode = state.room.id;
  const epoch = state.socialEpoch;
  const bar = $("reactionBar");
  state.reactionSending = true;
  bar?.setAttribute("aria-busy", "true");
  bar?.querySelectorAll("button").forEach(button => { button.disabled = true; });
  try {
    await rpc("wc2_reaction_send", { p_id: roomCode, p_emoji: emoji });
    if (state.room?.id !== roomCode || state.socialEpoch !== epoch) return;
    spawnReactionPopup({ emoji, player_name: getPlayerName() });
  } catch (error) {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      console.warn("Reaction send error:", error.message);
    }
  } finally {
    if (state.room?.id === roomCode && state.socialEpoch === epoch) {
      state.reactionSending = false;
      bar?.removeAttribute("aria-busy");
      bar?.querySelectorAll("button").forEach(button => { button.disabled = false; });
    }
  }
}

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
function updateAccountStatus(message = "") {
  const user = state.accountUser;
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
async function openProfile() {
  showScreen("profileScreen");
  const profileEpoch = ++state.profileEpoch;
  if ($("profileDisplayName")) $("profileDisplayName").textContent = getPlayerName();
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

// ==========================================
// 9. イベントリスナー登録
// ==========================================
function bindEvents() {
  // URLと画面を同期し、ブラウザの戻る・進むにも対応する。
  window.addEventListener("popstate", restoreScreenFromUrl);
  window.addEventListener("offline", handleNetworkOffline);
  window.addEventListener("online", handleNetworkOnline);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !state.room || !state.connected) return;
    pollRoomState();
    fetchChatMessages(state.room.id, state.socialEpoch).catch(() => {});
    fetchReactions(state.room.id, state.socialEpoch).catch(() => {});
    if (!state.presenceChannel && state.room.status !== "finished") startRoomPresence();
  });
  window.addEventListener("wc-screen-change", event => {
    const screenId = event.detail?.screenId;
    if (SCREEN_ROUTES[screenId]) showScreen(screenId);
  });
  $("homeBrand")?.addEventListener("click", event => {
    event.preventDefault();
    if (state.room) handleLeaveRoom();
    else {
      showScreen("homeScreen");
      window.dispatchEvent(new CustomEvent("wc-screen-restore", { detail: { screenId: "homeScreen" } }));
    }
  });

  // ホームのモード選択
  $("openOnline")?.addEventListener("click", () => showScreen("onlineSetupScreen"));
  $("closeOnline")?.addEventListener("click", () => showScreen("homeScreen"));
  document.querySelectorAll('input[name="playStyle"], #minWordLength, #maxWordLength, #forbiddenLetters, #requiredLetters, #requiredMode, #wordDifficulty')
    .forEach(node => node.addEventListener("input", renderCustomRulesHint));
  document.querySelectorAll('input[name="playStyle"]').forEach(node => node.addEventListener("change", renderCustomRulesHint));
  renderCustomRulesHint();
  $("saveLobbyRules")?.addEventListener("click", saveLobbyRules);
  $("specialChallengeChooseLetter")?.addEventListener("click", () => { state.specialChallengeType = "letter"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeChoosePos")?.addEventListener("click", () => { state.specialChallengeType = "pos"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeChooseLength")?.addEventListener("click", () => { state.specialChallengeType = "length"; state.specialChallengeValue = ""; state.specialChallengeStep = "detail"; renderAll(); });
  $("specialChallengeBack")?.addEventListener("click", () => { state.specialChallengeStep = "type"; state.specialChallengeType = ""; state.specialChallengeValue = ""; renderAll(); });
  $("specialChallengeLetterGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-letter]"); if (!button) return;
    state.specialChallengeValue = button.dataset.letter;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengePosGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-pos]"); if (!button) return;
    state.specialChallengeValue = button.dataset.pos;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengeLengthGrid")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-length]"); if (!button) return;
    state.specialChallengeValue = button.dataset.length;
    renderSpecialChallengeController(state.room, getCurrentPlayer());
  });
  $("specialChallengeSubmit")?.addEventListener("click", submitSpecialChallenge);

  // アカウント
  // 日本語IMEの変換中は入力値を加工しない。確定後にだけ正規化する。
  $("createRoomCode")?.addEventListener("compositionstart", () => {
    $("createRoomCode").dataset.composing = "true";
  });
  $("createRoomCode")?.addEventListener("compositionend", () => {
    delete $("createRoomCode").dataset.composing;
    $("createRoomCode").value = normalizeRoomCode($("createRoomCode").value);
  });
  $("createRoomCode")?.addEventListener("input", event => {
    if (event.isComposing || $("createRoomCode").dataset.composing === "true") return;
    $("createRoomCode").value = normalizeRoomCode($("createRoomCode").value);
  });
  $("createRoomCode")?.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat) {
      event.preventDefault();
      handleCreateRoom();
    }
  });
  $("player")?.addEventListener("change", saveProfileName);
  $("accountUpgrade")?.addEventListener("click", saveGuestAccount);
  $("accountLogin")?.addEventListener("click", loginExistingAccount);
  $("accountLogout")?.addEventListener("click", () => { void logoutToGuest(); });

  // プロフィール・ランキング（アカウントメニューから）
  $("accountProfileOpen")?.addEventListener("click", () => {
    $("accountPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    openProfile();
  });
  $("accountRankingsOpen")?.addEventListener("click", () => {
    $("accountPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    openRankings();
  });

  // プロフィール
  $("profileOpen")?.addEventListener("click", openProfile);
  $("rankingsOpen")?.addEventListener("click", openRankings);
  $("rankingCategory")?.addEventListener("change", openRankings);
  $("rankingsRefresh")?.addEventListener("click", openRankings);
  $("profileBack")?.addEventListener("click", () => showScreen("homeScreen"));
  $("rankingsBack")?.addEventListener("click", () => showScreen("homeScreen"));

  // アカウントパネル
  $("accountToggle")?.addEventListener("click", () => {
    const panel = $("accountPanel");
    const isOpen = panel.classList.toggle("hidden") === false;
    $("accountToggle").setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      $("settingsPanel")?.classList.add("hidden");
      $("settingsToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  // 設定・テーマ
  $("settingsToggle")?.addEventListener("click", () => {
    const panel = $("settingsPanel");
    const isOpen = panel.classList.toggle("hidden") === false;
    $("settingsToggle").setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      $("accountPanel")?.classList.add("hidden");
      $("accountToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  // パネル外をクリックしたら閉じる
  document.addEventListener("click", event => {
    if (!event.target.closest("#accountPanel, #accountToggle")) {
      $("accountPanel")?.classList.add("hidden");
      $("accountToggle")?.setAttribute("aria-expanded", "false");
    }
    if (!event.target.closest("#settingsPanel, #settingsToggle")) {
      $("settingsPanel")?.classList.add("hidden");
      $("settingsToggle")?.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    $("accountPanel")?.classList.add("hidden");
    $("settingsPanel")?.classList.add("hidden");
    $("accountToggle")?.setAttribute("aria-expanded", "false");
    $("settingsToggle")?.setAttribute("aria-expanded", "false");
  });
  $("darkTheme")?.addEventListener("click", () => applyTheme("dark"));
  $("lightTheme")?.addEventListener("click", () => applyTheme("light"));

  // ルーム作成・参加
  $("create")?.addEventListener("click", handleCreateRoom);
  $("join")?.addEventListener("click", handleJoinRoom);
  // 日本語IMEの変換中は入力値を加工しない。確定後にだけ正規化する。
  $("roomcode")?.addEventListener("compositionstart", () => {
    $("roomcode").dataset.composing = "true";
  });
  $("roomcode")?.addEventListener("compositionend", () => {
    delete $("roomcode").dataset.composing;
    $("roomcode").value = normalizeRoomCode($("roomcode").value);
  });
  $("roomcode")?.addEventListener("input", event => {
    if (event.isComposing || $("roomcode").dataset.composing === "true") return;
    $("roomcode").value = normalizeRoomCode($("roomcode").value);
  });
  $("roomcode")?.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat) {
      event.preventDefault();
      handleJoinRoom();
    }
  });

  // ロビー・ゲーム・リザルト操作
  $("start")?.addEventListener("click", handleStartGame);
  $("submitWord")?.addEventListener("click", handleSubmitWord);
  $("wordInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && !e.repeat) {
      e.preventDefault();
      handleSubmitWord();
    }
  });
  $("lastWord")?.addEventListener("click", toggleLastWordMeaning);
  $("togglePlayers")?.addEventListener("click", () => {
    const panel = $("gamePlayersCard");
    if (!panel) return;
    const isHidden = panel.classList.toggle("hidden");
    $("gameLayout")?.classList.toggle("players-collapsed", isHidden);
    const toggle = $("togglePlayers");
    toggle?.setAttribute("aria-pressed", String(!isHidden));
    if (toggle) toggle.textContent = isHidden ? "プレイヤーを表示 (P)" : "プレイヤーを隠す (P)";
  });
  $("speakWordBtn")?.addEventListener("click", () => {
    speakWord($("lastWordFront").textContent);
  });
  $("leave")?.addEventListener("click", handleLeaveRoom);
  $("backHome")?.addEventListener("click", handleLeaveRoom);
  $("resultHome")?.addEventListener("click", handleLeaveRoom);

  // ルームコードコピー
  $("copyCode")?.addEventListener("click", async () => {
    if (!state.room) return;
    const button = $("copyCode");
    const code = state.room.id;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const temporary = document.createElement("textarea");
        temporary.value = code;
        temporary.style.position = "fixed";
        temporary.style.opacity = "0";
        document.body.appendChild(temporary);
        temporary.select();
        const copied = document.execCommand("copy");
        temporary.remove();
        if (!copied) throw new Error("copy unavailable");
      }
      button.textContent = "コピーしました！";
      button.classList.add("copied");
    } catch (_) {
      button.textContent = code;
      button.classList.add("copy-failed");
    }
    clearTimeout(button._feedbackTimer);
    button._feedbackTimer = setTimeout(() => {
      if (!button.isConnected) return;
      button.textContent = "コードをコピー";
      button.classList.remove("copied", "copy-failed");
    }, 1800);
  });

  // チャット・リアクション
  $("chatToggle")?.addEventListener("click", openChatDrawer);
  $("chatClose")?.addEventListener("click", closeChatDrawer);
  $("chatForm")?.addEventListener("submit", handleSendChat);
  $("chatInput")?.addEventListener("input", updateChatComposer);
  updateChatComposer();
  $("reactionBar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-emoji]");
    if (btn) handleSendReaction(btn.dataset.emoji);
  });

  // 対戦中の履歴を開閉しても、ブラウザによる自動スクロールを起こさない。
  const toggleHistoryWithoutScroll = (summary) => {
    const details = summary.closest("details.multi-history-wrap");
    if (!details) return;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    details.open = !details.open;
    summary.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const root = document.documentElement;
      const previousBehavior = root.style.scrollBehavior;
      root.style.scrollBehavior = "auto";
      window.scrollTo(scrollX, scrollY);
      requestAnimationFrame(() => { root.style.scrollBehavior = previousBehavior; });
    });
  };
  $("multiHistory")?.closest("details")?.querySelector("summary")?.addEventListener("click", event => {
    event.preventDefault();
    toggleHistoryWithoutScroll(event.currentTarget);
  });
  $("multiHistory")?.closest("details")?.querySelector("summary")?.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggleHistoryWithoutScroll(event.currentTarget);
  });

  // キーボードショートカット
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const isTyping = target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

    if (!isTyping && !e.repeat && e.key.toLowerCase() === "c" && state.room) {
      e.preventDefault();
      $("chatDrawer").classList.contains("open") ? closeChatDrawer() : openChatDrawer();
    }
    if (!isTyping && e.code === "Space" && $("gameScreen").classList.contains("active") && isMyTurn() && !specialChallengeIsSelecting()) {
      e.preventDefault();
      $("wordInput")?.focus({ preventScroll: true });
    }
    if (!isTyping && !e.repeat && e.key.toLowerCase() === "p" && $("gameScreen").classList.contains("active")) {
      e.preventDefault();
      const panel = $("gamePlayersCard");
      if (panel) {
        const isHidden = panel.classList.toggle("hidden");
        const layout = $("gameLayout");
        layout?.classList.toggle("players-collapsed", isHidden);
        const toggle = $("togglePlayers");
        if (toggle) {
          toggle.setAttribute("aria-pressed", String(!isHidden));
          toggle.textContent = isHidden ? "プレイヤーを表示 (P)" : "プレイヤーを隠す (P)";
        }
      }
    }
    if (e.key === "Escape") {
      closeChatDrawer();
    }
  });
}

// アプリ起動
initApp();