// ルーム内チャット・リアクションを管理するコントローラー。
export function createSocialController(dependencies) {
  const {
    state, $, getSupabaseClient, getPlayerName, playerId,
    escapeHtml, rpc, ALLOWED_REACTIONS, CHAT_POLL_INTERVAL_MS
  } = dependencies;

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


  return {
    startSocialPolling,
    fetchChatMessages,
    fetchReactions,
    openChatDrawer,
    closeChatDrawer,
    updateChatComposer,
    handleSendChat,
    handleSendReaction
  };
}
