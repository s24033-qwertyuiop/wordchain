const CACHE_KEY = "wc_dictionary_cache_v1";
const MAX_CACHE = 250;

function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); }
  catch (_) { return {}; }
}
function writeCache(cache) {
  const entries = Object.entries(cache).slice(-MAX_CACHE);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries))); }
  catch (_) { /* キャッシュ保存に失敗しても辞書検索は継続 */ }
}

function normalizeEntry(data, requestedWord) {
  const entries = (data?.entries || []).filter(entry => entry?.language?.code === "en");
  if (!entries.length) throw new Error("辞書に見つからない単語です。別の単語を入力してください。");
  const parts = [...new Set(entries.map(entry => String(entry.partOfSpeech || "").toLowerCase()).filter(Boolean))];
  const definitions = [];
  const translations = [];
  const relatedForms = [];
  let lemma = String(data.word || requestedWord).toLowerCase();

  for (const entry of entries) {
    for (const form of entry.forms || []) {
      if (form?.word) relatedForms.push(String(form.word).toLowerCase());
    }
    for (const sense of entry.senses || []) {
      if (sense?.definition) definitions.push(sense.definition);
      for (const translation of sense?.translations || []) {
        if (translation?.language?.code === "ja" && translation.word) translations.push(translation.word);
      }
      const description = String(sense?.definition || "");
      const rootMatch = description.match(/(?:simple past|past tense|past participle|present participle|third-person singular|plural|comparative|superlative)(?: tense| form)? of ([a-z][a-z-]*)/i);
      if (rootMatch) lemma = rootMatch[1].toLowerCase();
    }
  }
  return {
    word: String(data.word || requestedWord).toLowerCase(),
    parts,
    definitions: [...new Set(definitions)],
    japanese: [...new Set(translations)].slice(0, 3).join("、"),
    lemma,
    forms: [...new Set(relatedForms)],
    sourceUrl: typeof data?.source?.url === "string" ? data.source.url : ""
  };
}

export async function lookupDictionaryWord(word) {
  const key = String(word || "").trim().toLowerCase();
  if (!/^[a-z]{2,}$/.test(key)) throw new Error("英字2文字以上で入力してください。");
  const cache = readCache();
  if (cache[key]) return cache[key];

  let response;
  let data;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    response = await fetch(`https://freedictionaryapi.com/api/v1/entries/en/${encodeURIComponent(key)}?translations=true`, { signal: controller.signal });
    if (response.ok) data = await response.json();
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("辞書の応答に時間がかかっています。もう一度試してください。");
    if (error instanceof SyntaxError) throw new Error("辞書データを読み取れませんでした。もう一度お試しください。");
    throw new Error("辞書に接続できませんでした。通信を確認して、もう一度試してください。");
  } finally {
    clearTimeout(timeout);
  }
  if (response.status === 404) throw new Error("辞書に見つからない単語です。別の単語を入力してください。");
  if (response.status === 429) throw new Error("辞書APIの利用上限に達しました。少し時間をおいて再試行してください。");
  if (!response.ok) throw new Error(`辞書APIでエラーが発生しました（${response.status}）。`);
  const result = normalizeEntry(data, key);
  cache[key] = result;
  writeCache(cache);
  return result;
}
const TRANSLATION_CACHE_KEY = "wc_japanese_meaning_cache_v1";
function readTranslationCache() {
  try { return JSON.parse(localStorage.getItem(TRANSLATION_CACHE_KEY) || "{}"); }
  catch { return {}; }
}
function saveTranslationCache(cache) {
  try {
    const entries = Object.entries(cache).slice(-500);
    localStorage.setItem(TRANSLATION_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* 保存できなくても検索を続ける */ }
}

// 辞書本体に日本語訳がない場合だけ、補助翻訳で意味を補う。
export async function lookupJapaneseMeaning(word, entry = null) {
  const key = String(word || "").trim().toLowerCase();
  if (!key) return "";
  const cache = readTranslationCache();
  if (cache[key]) return cache[key];
  const firstDefinition = (entry?.definitions || []).slice(0, 1).map(value => {
    const source = String(value || "");
    let result = "";
    let bytes = 0;
    for (const character of source) {
      const size = new TextEncoder().encode(character).length;
      if (bytes + size > 450) break;
      result += character;
      bytes += size;
    }
    return result;
  });
  const candidates = [key, ...firstDefinition].filter(Boolean);
  for (const sourceText of candidates) {
    try {
      const url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(sourceText) + "&langpair=en%7Cja";
      const response = await fetch(url, { signal: AbortSignal.timeout(6500) });
      if (!response.ok) continue;
      const data = await response.json();
      const translated = String(data?.responseData?.translatedText || "").trim();
      if (!translated || !/[ぁ-んァ-ヶ一-龠]/.test(translated)) continue;
      cache[key] = translated;
      saveTranslationCache(cache);
      return translated;
    } catch { /* 補助翻訳が使えなくても単語判定には影響させない */ }
  }
  return "";
}
