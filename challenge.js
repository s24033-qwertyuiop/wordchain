import { lookupDictionaryWord, lookupJapaneseMeaning } from "./dictionary.js";
import { escapeHtml } from "./common.js";

const $ = id => document.getElementById(id);
const POS_JA = { noun: "名詞", verb: "動詞", adjective: "形容詞", adverb: "副詞" };
const POS_KEYS = Object.keys(POS_JA);
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
let state = null;
let completedRun = null;
let tick = null;
let checking = false;
let announcementTimer = null;
let correctFeedbackTimer = null;

const RESTRICTION_POOL = [
  { family: "length", id: "len4", title: "4文字以上", detail: "4文字未満の単語は使用できません。", difficulty: "easy", weight: 6, min: 4 },
  { family: "length", id: "len6", title: "6文字以上", detail: "6文字未満の単語は使用できません。", difficulty: "medium", weight: 4, min: 6 },
  { family: "length", id: "len10", title: "10文字以上", detail: "10文字未満の単語は使用できません。", difficulty: "hard", weight: 2, min: 10 },
  ...["t", "s", "e", "n", "r", "d", "y", "g"].map(letter => ({ family: "ending", id: `end-${letter}`, title: `「${letter.toUpperCase()}」で終わる単語は禁止`, detail: `最後の文字が ${letter.toUpperCase()} の単語は使用できません。`, difficulty: "medium", weight: 3, letter })),
  ...POS_KEYS.map(pos => ({ family: `pos-${pos}`, id: `pos-${pos}`, title: `${POS_JA[pos]}は禁止`, detail: `${POS_JA[pos]}として使う単語は使用できません。別の品詞としても使える単語は、その品詞が許可されていれば使用できます。`, difficulty: pos === "verb" || pos === "noun" ? "hard" : "medium", weight: pos === "verb" || pos === "noun" ? 2 : 3, pos }))
];

function showScreen(id) {
  ["homeScreen", "onlineSetupScreen", "lobbyScreen", "gameScreen", "resultScreen", "challengeSetupScreen", "challengeGameScreen", "challengeResultScreen"].forEach(screen => $(screen)?.classList.toggle("active", screen === id));
  window.dispatchEvent(new CustomEvent("wc-screen-change", { detail: { screenId: id } }));
  window.scrollTo({ top: 0, behavior: window.matchMedia?.("(pointer: coarse)").matches ? "auto" : "smooth" });
}
function chooseWeighted(items) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let pick = Math.random() * total;
  for (const item of items) { pick -= item.weight; if (pick <= 0) return item; }
  return items[items.length - 1];
}
function nextRestrictionDelay(count) {
  const ranges = count === 0 ? [45000, 65000] : count === 1 ? [35000, 50000] : count === 2 ? [28000, 42000] : count === 3 ? [22000, 34000] : [16000, 28000];
  return ranges[0] + Math.random() * (ranges[1] - ranges[0]);
}
function getAvailableRestrictions() {
  const usedFamilies = new Set(state.restrictions.map(item => item.family));
  const endingCount = state.restrictions.filter(item => item.family === "ending").length;
  const bannedPos = new Set(state.restrictions.filter(item => item.pos).map(item => item.pos));
  return RESTRICTION_POOL.filter(item => {
    if (usedFamilies.has(item.family)) return false;
    if (item.family === "ending" && endingCount >= 3) return false;
    if (item.pos && bannedPos.size >= 3) return false;
    return true;
  });
}
function scheduleRestriction() {
  const candidates = getAvailableRestrictions();
  if (!candidates.length) { state.nextRestriction = null; renderRestrictionPreview(); return; }
  state.nextRestriction = chooseWeighted(candidates);
  state.nextRestrictionAt = Date.now() + nextRestrictionDelay(state.restrictions.length);
  renderRestrictionPreview();
}
function renderRestrictionPreview() {
  const node = $("nextRestriction");
  if (!state?.nextRestriction) { node.textContent = "これ以上追加される制限はありません"; return; }
  node.textContent = `次の制限：${state.nextRestriction.title}（追加時刻は非公開）`;
  node.className = `next-restriction ${state.nextRestriction.difficulty}`;
}
function renderRestrictions() {
  const root = $("activeRestrictions");
  const count = $("challengeRestrictionCount");
  if (count) count.textContent = String(state.restrictions.length);
  if (!state.restrictions.length) {
    root.innerHTML = '<span class="restriction-empty">まだ制限はありません</span>';
    return;
  }
  root.innerHTML = state.restrictions.map((item, index) => {
    const symbol = item.min ? `${item.min}+` : item.letter ? `×${item.letter.toUpperCase()}` : `×${POS_JA[item.pos][0]}`;
    return `<button type="button" class="restriction-tile ${item.difficulty}" data-index="${index}" title="${escapeHtml(item.title)}" aria-label="${escapeHtml(item.title)}"><strong>${symbol}</strong><small>${index + 1}</small></button>`;
  }).join("");
}
function showAnnouncement(item) {
  const layer = $("restrictionAnnouncement");
  layer.textContent = `新しい制限：${item.title}`;
  layer.className = `restriction-announcement show ${item.difficulty}`;
  clearTimeout(announcementTimer);
  announcementTimer = setTimeout(() => layer.classList.remove("show"), 2400);
}
function activateRestriction() {
  if (!state.nextRestriction) return;
  const item = state.nextRestriction;
  state.restrictions.push(item);
  showAnnouncement(item);
  renderRestrictions();
  scheduleRestriction();
}
function startChallenge() {
  hideCorrectFeedback();
  completedRun = null;
  const seconds = Number($("challengeSeconds").value || 20);
  const startLetter = LETTERS[Math.floor(Math.random() * LETTERS.length)];
  state = {
    startedAt: Date.now(), deadline: Date.now() + seconds * 1000, seconds,
    lastWord: "", requiredLetter: startLetter, usedWords: new Set(), usedLemmas: new Set(),
    restrictions: [], score: 0, wordCount: 0, streak: 0, bestStreak: 0, longestWord: "", highestRarity: "COMMON", rarityRank: 1, allWords: [],
    nextRestriction: null, nextRestrictionAt: 0, recentWords: [],
    rarityCounts: { common: 0, uncommon: 0, rare: 0, ultra: 0 }
  };
  $("challengeCurrentWord").textContent = startLetter.toUpperCase();
  $("challengeCurrentMeaning").textContent = "最初の単語を入力してください。";
  $("challengeHint").textContent = `「${startLetter.toUpperCase()}」から始まる単語を入力`;
  $("challengeInput").value = "";
  $("challengeScore").textContent = "0";
  $("challengeWordCount").textContent = "0";
  $("challengeCombo").textContent = "0";
  let savedBest = 0;
  try { savedBest = Number(JSON.parse(localStorage.getItem("wc_solo_best_v1") || "{}").score || 0); } catch {}
  $("challengeLiveBest").textContent = savedBest.toLocaleString("ja-JP");
  $("challengeMessage").textContent = "最初の単語を入力しよう。";
  $("challengeMessage").className = "notice good";
  $("challengeInput").disabled = false;
  $("challengeSubmit").disabled = false;
  renderRestrictions();
  renderRecentWords();
  scheduleRestriction();
  renderChallengeClock();
  showScreen("challengeGameScreen");
  $("challengeInput").focus({ preventScroll: true });
  if (tick) clearInterval(tick);
  tick = setInterval(updateChallenge, 200);
}
function updateChallenge() {
  if (!state) return;
  const now = Date.now();
  const secondsLeft = Math.max(0, Math.ceil((state.deadline - now) / 1000));
  renderChallengeClock(secondsLeft);
  if (state.nextRestrictionAt && now >= state.nextRestrictionAt) activateRestriction();
  if (secondsLeft <= 0 && !checking) finishChallenge();
}
function showCorrectFeedback(word, points, streak, rarityLabel) {
  const layer = $("challengeCorrectFeedback");
  if (!layer) return;
  $("challengeFeedbackWord").textContent = word.toUpperCase();
  $("challengeFeedbackPoints").textContent = `+${points} PT`;
  $("challengeFeedbackStreak").textContent = streak >= 2 ? `${streak} COMBO` : "CORRECT";
  $("challengeFeedbackRarity").textContent = rarityLabel && rarityLabel !== "COMMON" ? rarityLabel : "";
  layer.className = `challenge-correct-feedback show${streak >= 5 ? " combo-high" : streak >= 3 ? " combo-mid" : ""}`;
  layer.setAttribute("aria-hidden", "false");
  clearTimeout(correctFeedbackTimer);
  correctFeedbackTimer = setTimeout(hideCorrectFeedback, 1050);
}

function hideCorrectFeedback() {
  clearTimeout(correctFeedbackTimer);
  correctFeedbackTimer = null;
  const layer = $("challengeCorrectFeedback");
  if (!layer) return;
  layer.classList.remove("show", "combo-mid", "combo-high");
  layer.setAttribute("aria-hidden", "true");
}

function initChallengeTimerDrag() {
  const dock = $("challengeFloatingTimer");
  const handle = $("challengeTimerHandle");
  if (!dock || !handle || dock.dataset.dragReady) return;
  dock.dataset.dragReady = "true";
  let drag = null;
  const finish = event => {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.id)) return;
    drag = null;
    dock.classList.remove("is-dragging");
  };
  handle.addEventListener("pointerdown", event => {
    if (event.button !== undefined && event.button !== 0) return;
    const rect = dock.getBoundingClientRect();
    drag = { id:event.pointerId, x:event.clientX, y:event.clientY, left:rect.left, top:rect.top };
    dock.style.left = rect.left + "px";
    dock.style.top = rect.top + "px";
    dock.style.right = "auto";
    dock.classList.add("is-dragging");
    try { handle.setPointerCapture(event.pointerId); } catch (_) {}
    event.preventDefault();
  });
  document.addEventListener("pointermove", event => {
    if (!drag || event.pointerId !== drag.id) return;
    const maxX = Math.max(8, innerWidth - dock.offsetWidth - 8);
    const maxY = Math.max(8, innerHeight - dock.offsetHeight - 8);
    dock.style.left = Math.max(8,Math.min(maxX,drag.left+event.clientX-drag.x))+"px";
    dock.style.top = Math.max(8,Math.min(maxY,drag.top+event.clientY-drag.y))+"px";
    event.preventDefault();
  }, {passive:false});
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
  handle.addEventListener("keydown", event => {
    const step = event.shiftKey ? 40 : 12;
    const rect = dock.getBoundingClientRect();
    if (event.key === "Home") {
      dock.style.left = "auto"; dock.style.right = "12px"; dock.style.top = "12px";
      event.preventDefault(); return;
    }
    const moves = { ArrowLeft: [-step,0], ArrowRight: [step,0], ArrowUp: [0,-step], ArrowDown: [0,step] };
    const move = moves[event.key];
    if (!move) return;
    dock.style.left = Math.max(8,Math.min(innerWidth-dock.offsetWidth-8,rect.left+move[0]))+"px";
    dock.style.top = Math.max(8,Math.min(innerHeight-dock.offsetHeight-8,rect.top+move[1]))+"px";
    dock.style.right = "auto";
    event.preventDefault();
  });
}
function renderChallengeClock(secondsLeft = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000))) {
  const timer = $("challengeTimer");
  const progress = $("challengeTimerProgress");
  if (timer) {
    timer.textContent = secondsLeft;
    timer.classList.toggle("urgent", secondsLeft <= 5);
    timer.classList.toggle("critical", secondsLeft <= 3);
    timer.setAttribute("aria-label", `残り${secondsLeft}秒`);
  }
  if (progress && state) {
    const percent = Math.max(0, Math.min(100, (state.deadline - Date.now()) / (state.seconds * 1000) * 100));
    progress.style.width = `${percent}%`;
    progress.parentElement?.setAttribute("aria-valuenow", String(Math.round(percent)));
    progress.parentElement?.classList.toggle("urgent", secondsLeft <= 5);
    progress.parentElement?.classList.toggle("critical", secondsLeft <= 3);
  }
}

function rarityFor(word, entry) {
  const rareChars = (word.match(/[qzxjkv]/g) || []).length;
  const hasJa = Boolean(entry?.japanese);
  const rarityScore = word.length * 1.2 + rareChars * 4 + (hasJa ? 0 : 3);

  if (rarityScore >= 18) return { key: "ultra", rank: 4, label: "ULTRA RARE", multiplier: 2.0 };
  if (rarityScore >= 13) return { key: "rare", rank: 3, label: "RARE", multiplier: 1.5 };
  if (rarityScore >= 9) return { key: "uncommon", rank: 2, label: "UNCOMMON", multiplier: 1.25 };
  return { key: "common", rank: 1, label: "COMMON", multiplier: 1.0 };
}

function checkRestrictions(word, entry) {
  for (const item of state.restrictions) {
    if (item.min && word.length < item.min) return `${item.title}の制限に違反しています。`;
    if (item.letter && word.endsWith(item.letter)) return `${item.title}の制限に違反しています。`;
  }
  const bannedParts = new Set(state.restrictions.filter(item => item.pos).map(item => item.pos));
  if (bannedParts.size) {
    const parts = entry.parts || [];
    if (parts.length && parts.every(part => bannedParts.has(part))) {
      return `使用できる品詞がありません（${[...bannedParts].map(pos => POS_JA[pos]).join("・")}は禁止）。`;
    }
  }
  return "";
}
function scoreFor(word, rarity) {
  const lengthBonus = word.length >= 11 ? 15 : word.length >= 9 ? 12 : word.length >= 7 ? 8 : word.length >= 5 ? 6 : word.length >= 3 ? 4 : 2;
  const restrictionBonus = 1 + state.restrictions.length * 0.15;
  return Math.round(lengthBonus * rarity.multiplier * restrictionBonus);
}
async function submitChallengeWord() {
  if (!state || checking) return;
  const word = $("challengeInput").value.trim().toLowerCase();
  if (!/^[a-z]{2,}$/.test(word)) { $("challengeInput").value = ""; setChallengeMessage("英字2文字以上で入力してください。", "bad"); return; }
  if (word[0] !== state.requiredLetter) { $("challengeInput").value = ""; setChallengeMessage(`「${state.requiredLetter.toUpperCase()}」から始まる単語を入力してください。`, "bad"); return; }
  if (state.usedWords.has(word)) { $("challengeInput").value = ""; setChallengeMessage("その単語はすでに使われています。", "bad"); return; }
  hideCorrectFeedback();
  checking = true;
  document.querySelector(".challenge-word-entry")?.setAttribute("aria-busy", "true");
  $("challengeInput").value = "";
  $("challengeInput").disabled = true;
  $("challengeSubmit").disabled = true;
  setChallengeMessage("辞書で確認しています…", "");
  try {
    const entry = await lookupDictionaryWord(word);
    if (Date.now() >= state.deadline) {
      finishChallenge();
      return;
    }
    const restrictionError = checkRestrictions(word, entry);
    if (restrictionError) throw new Error(restrictionError);
    if (state.usedLemmas.has(entry.lemma)) throw new Error(`同じ原形（${entry.lemma}）の単語はすでに使われています。`);
    const rarity = rarityFor(word, entry);
    const points = scoreFor(word, rarity);
    state.usedWords.add(word);
    state.usedLemmas.add(entry.lemma);
    state.lastWord = word;
    state.requiredLetter = word.slice(-1);
    state.score += points;
    state.wordCount += 1;
    state.streak += 1;
    state.bestStreak = Math.max(state.bestStreak, state.streak);
    if (word.length > state.longestWord.length) state.longestWord = word;
    state.rarityCounts[rarity.key] += 1;
    if (rarity.rank >= state.rarityRank) {
      state.rarityRank = rarity.rank;
      state.highestRarity = `${rarity.label}（${word}）`;
    }
    const wordRecord = { word, japanese: entry.japanese || "意味を取得中…", points, rarity: rarity.label };
    state.allWords.unshift(wordRecord);
    state.recentWords.unshift(wordRecord);
    state.recentWords = state.recentWords.slice(0, 8);
    state.deadline = Date.now() + state.seconds * 1000;
    $("challengeCurrentWord").textContent = word;
    $("challengeCurrentMeaning").textContent = entry.japanese || "意味を取得中…";
    $("challengeHint").textContent = `次は「${state.requiredLetter.toUpperCase()}」から始まる単語`;
    $("challengeScore").textContent = state.score;
    $("challengeLiveBest").textContent = Math.max(state.score, Number($("challengeLiveBest").textContent.replace(/,/g, "") || 0)).toLocaleString("ja-JP");
    $("challengeWordCount").textContent = state.wordCount;
    $("challengeCombo").textContent = state.streak;
    $("challengeCombo").classList.toggle("combo-hot", state.streak >= 5);
    const rarityTag = rarity.rank >= 2 ? ` [${rarity.label}]` : "";
    setChallengeMessage(`正解！ ${word}${rarityTag} +${points} pt`, "good");
    showCorrectFeedback(word, points, state.streak, rarity.label);
    if (entry.sourceUrl && /^https:\/\//i.test(entry.sourceUrl)) {
      const sourceLink = document.createElement("a");
      sourceLink.href = entry.sourceUrl;
      sourceLink.target = "_blank";
      sourceLink.rel = "noopener noreferrer";
      sourceLink.textContent = " Wiktionaryの出典";
      sourceLink.className = "dictionary-source-link";
      $("challengeMessage").append(sourceLink);
    }
    renderRecentWords();
    renderChallengeClock();
    // 日本語訳が欠けている単語だけ、裏側で補完して履歴へ反映する。
    if (!entry.japanese) {
      lookupJapaneseMeaning(word, entry).then(japanese => {
        const meaning = japanese || (entry.definitions?.[0] ? "英語の説明：" + entry.definitions[0] : "意味を取得できませんでした");
        wordRecord.japanese = meaning;
        if (state && state.recentWords.includes(wordRecord)) {
          renderRecentWords();
          if (state.lastWord === word) $("challengeCurrentMeaning").textContent = meaning;
        }
        if (completedRun && completedRun.allWords.includes(wordRecord) && $("challengeResultScreen").classList.contains("active")) {
          renderChallengeResultHistory(completedRun);
        }
      });
    }
  } catch (error) {
    if (state) {
      state.streak = 0;
      $("challengeCombo").textContent = "0";
      $("challengeCombo").classList.remove("combo-hot");
    }
    setChallengeMessage(error.message || "判定に失敗しました。", "bad");
  } finally {
    checking = false;
    document.querySelector(".challenge-word-entry")?.removeAttribute("aria-busy");
    if (state && $("challengeGameScreen").classList.contains("active")) {
      $("challengeInput").disabled = false;
      $("challengeSubmit").disabled = false;
      $("challengeInput").focus({ preventScroll: true });
    }
  }
}
function setChallengeMessage(message, kind) {
  $("challengeMessage").textContent = message;
  $("challengeMessage").className = `notice ${kind}`.trim();
}
function renderRecentWords() {
  const count = $("challengeHistoryCount");
  if (count) count.textContent = `${state.recentWords.length}語`;
  $("challengeHistory").innerHTML = state.recentWords.map(item => `<div class="history-row"><strong>${escapeHtml(item.word)}</strong><span>${escapeHtml(item.japanese || "訳なし")}</span><b>+${item.points}</b></div>`).join("") || '<span class="restriction-empty">まだありません</span>';
}

function renderChallengeResultHistory(run) {
  const history = run?.allWords || [];
  $("challengeResultHistory").innerHTML = history.map((item, index) => `<div class="history-row"><strong>${history.length - index}. ${escapeHtml(item.word)}</strong><span>${escapeHtml(item.japanese || "訳なし")} · ${escapeHtml(item.rarity)}</span><b>+${item.points} pt</b></div>`).join("") || '<p class="restriction-empty">単語履歴はありません。</p>';
}

function finishChallenge() {
  if (!state) return;
  hideCorrectFeedback();
  if (tick) clearInterval(tick);
  tick = null;
  const duration = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
  $("challengeResultScore").textContent = `${state.score} pt`;
  $("challengeResultWords").textContent = state.wordCount;
  $("challengeResultDuration").textContent = `${Math.floor(duration / 60)}分${duration % 60}秒`;
  $("challengeResultRestrictions").textContent = state.restrictions.length;
  $("challengeResultStreak").textContent = state.bestStreak;
  $("challengeResultLongest").textContent = state.longestWord || "—";
  const bestKey = "wc_solo_best_v1";
  let best = { score: 0, words: 0, restrictions: 0 };
  try { best = { ...best, ...JSON.parse(localStorage.getItem(bestKey) || "{}") }; } catch {}
  best.score = Math.max(Number(best.score || 0), state.score);
  best.words = Math.max(Number(best.words || 0), state.wordCount);
  best.restrictions = Math.max(Number(best.restrictions || 0), state.restrictions.length);
  best.updatedAt = Date.now();
  try { localStorage.setItem(bestKey, JSON.stringify(best)); } catch {}
  $("challengeResultBest").textContent = `${Number(best.score).toLocaleString("ja-JP")} pt / ${best.words}語`;
  $("challengeResultList").innerHTML = state.restrictions.map(item => `<li class="${item.difficulty}">${escapeHtml(item.title)}</li>`).join("") || "<li>制限は追加されませんでした。</li>";
  completedRun = state;
  renderChallengeResultHistory(completedRun);
  const c = state.rarityCounts;
  $("challengeResultRarity").textContent = state.wordCount
    ? `最高レア度：${state.highestRarity}（ULTRA:${c.ultra} / RARE:${c.rare} / UNCOMMON:${c.uncommon} / COMMON:${c.common}）`
    : "単語は入力されませんでした。";
  showScreen("challengeResultScreen");
  state = null;
}
function confirmLeaveChallenge() {
  hideCorrectFeedback();
  if (!state) { showScreen("homeScreen"); return; }
  if (!confirm("Challengeを終了してホームに戻りますか？今回の結果は保存されません。")) return;
  if (tick) clearInterval(tick);
  tick = null;
  state = null;
  showScreen("homeScreen");
}
function initChallenge() {
  initChallengeTimerDrag();
  window.addEventListener("wc-screen-restore", event => {
    if (event.detail?.screenId === "homeScreen" && state) {
      if (!confirm("チャレンジを終了してホームに戻りますか？今回の結果は保存されません。")) {
        showScreen("challengeGameScreen");
        return;
      }
      if (tick) clearInterval(tick);
      tick = null;
      hideCorrectFeedback();
      state = null;
    }
  });
  $("openChallenge").addEventListener("click", () => showScreen("challengeSetupScreen"));
  $("challengeBack").addEventListener("click", () => showScreen("homeScreen"));
  $("challengeStart").addEventListener("click", startChallenge);
  $("challengeSubmit").addEventListener("click", submitChallengeWord);
  $("challengeInput").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat) {
      event.preventDefault();
      submitChallengeWord();
    }
  });
  $("challengeLeave").addEventListener("click", confirmLeaveChallenge);
  $("challengeRetry").addEventListener("click", startChallenge);
  $("challengeResultHome").addEventListener("click", () => { state = null; showScreen("homeScreen"); });
  $("activeRestrictions").addEventListener("click", event => {
    const button = event.target.closest("button[data-index]");
    if (!button || !state) return;
    const item = state.restrictions[Number(button.dataset.index)];
    if (item) alert(`${item.title}\n\n${item.detail}`);
  });
  document.addEventListener("keydown", event => {
    const target = event.target;
    const typing = target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    if (state && !typing && event.code === "Space" && !event.repeat && $("challengeGameScreen").classList.contains("active")) {
      event.preventDefault(); $("challengeInput").focus({ preventScroll: true });
    }
    if (event.key === "Escape" && state && $("challengeGameScreen").classList.contains("active")) confirmLeaveChallenge();
  });
}

initChallenge();