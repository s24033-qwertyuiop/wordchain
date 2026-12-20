// アプリ全体で共有する副作用のない共通処理。
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '\"': "&quot;",
    "'": "&#39;"
  }[char]));
}

export function normalizeRuleLetters(value) {
  return [...new Set(String(value || "").toLowerCase().replace(/[^a-z]/g, ""))].join("");
}

export function buildRulesDraft({ style, minLength, maxLength, forbiddenLetters, requiredLetters, requiredMode }) {
  const required = normalizeRuleLetters(requiredLetters);
  return {
    version: 2,
    style,
    min_length: Number(minLength || 2),
    max_length: Number(maxLength || 0),
    forbidden_letters: normalizeRuleLetters(forbiddenLetters),
    required_letters: required,
    required_mode: requiredMode || "any",
    required_letter: required.length === 1 ? required : ""
  };
}
