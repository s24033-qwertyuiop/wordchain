export function createRoomEntryController(dependencies) {
  const { state, $, getPlayerName, setEntryError, rpc, playerId, getCustomRulesDraft, enterRoom, setNotice } = dependencies;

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

    // ルーム作成後の設定保存に失敗しても、作成済みルームへ入れる。
    // ホームに取り残されて同じコードで再作成できなくなる状態を防ぐ。
    let configuredRoom = roomData;
    let rulesSaveWarning = "";
    try {
      const customRules = getCustomRulesDraft();
      await rpc("wc2_set_rules", { p_id: code, p_pid: playerId, p_rules: customRules });
      configuredRoom = await rpc("wc2_get", { p_id: code });
    } catch (rulesError) {
      console.warn("Room created, but custom rules could not be saved:", rulesError.message);
      rulesSaveWarning = "ルームは作成されましたが、追加ルールの保存に失敗しました。ロビーで設定を確認してください。";
    }
    enterRoom(configuredRoom);
    if (rulesSaveWarning) setNotice("lobbyMessage", rulesSaveWarning, "bad");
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


  return {
    normalizeRoomCode,
    isValidRoomCode,
    handleCreateRoom,
    handleJoinRoom,
    restoreRoomSession
  };
}
