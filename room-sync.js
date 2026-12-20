export function createRoomSyncController(dependencies) {
  const {
    state, rpc, playerId, enterRoom, getCurrentPlayer, setConnectionStatus,
    triggerWordAcceptedEffect, renderAll, syncScreenWithRoomStatus,
    triggerTurnChangeEffect, $, stopRoomPresence, setNotice
  } = dependencies;

async function pollRoomState() {
  // 遅い通信によるポーリングの重複と、退出後の古い応答による画面復帰を防ぐ。
  if (!state.room || !state.connected || state.pollInFlight) return;
  const roomCode = state.room.id;
  const pollEpoch = state.socialEpoch;
  state.pollInFlight = true;
  try {
    let latest = await rpc("wc2_get", { p_id: roomCode });
    if (latest.status === "finished") {
      try {
        latest.game_state = { ...(latest.game_state || {}), rematchStatus: await rpc("wc2_rematch_status", { p_id: roomCode }) };
      } catch (voteError) { console.warn("Rematch vote sync warning:", voteError.message); }
      const myVote = latest.game_state?.rematchStatus?.votes?.find(v => (v.player_id || v.playerId) === playerId);
      const nextCode = latest.game_state?.rematch?.newRoomCode;
      if (myVote?.wants_rematch === true && nextCode) {
        const nextRoom = await rpc("wc2_get", { p_id: nextCode });
        if (nextRoom?.status === "playing" && state.room?.id === roomCode && state.socialEpoch === pollEpoch) {
          enterRoom(nextRoom);
          return;
        }
      }
    }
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
      stopRoomPresence();
      if (state.timers.timerTicker) clearInterval(state.timers.timerTicker);
      if (state.timers.chatPoller) clearInterval(state.timers.chatPoller);
      state.timers.timerTicker = null; state.timers.chatPoller = null;
      $("chatToggle")?.classList.add("hidden");
      if (!state.timers.roomPoller) { state.timers.roomPollMode = "rematch"; state.timers.roomPoller = setInterval(pollRoomState, 1600); }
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

  return { pollRoomState };
}
