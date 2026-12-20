export function createPresenceController(dependencies) {
  const { state, getSupabaseClient, playerId, getPlayerName, renderAll } = dependencies;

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


  return { stopRoomPresence, startRoomPresence };
}
