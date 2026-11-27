// Validates content messages against the injected document and the selected player.
const controls = new Set(['apply', 'cdPrep', 'drift', 'effect', 'partyState']);
const videoEvents = new Set(['play', 'pause', 'seek', 'tick', 'cdTime', 'buffering', 'ready', 'blocked']);

function sendToPlayer(tabId, frame, command) {
  void chrome.tabs.sendMessage(tabId, { to: 'frames', ...command }, { documentId: frame.documentId }).catch(() => {});
}

function selectedPlayer(tabId) { return playerAccess.get(tabId)?.selected; }

function updateSelection(tabId, access) {
  const old = access.selected;
  let selected;
  let area = 0;
  for (const [frameId, frame] of access.documents) {
    if (frame.area > area || (frame.area === area && area > 0 && frameId === 0)) {
      selected = frame;
      area = frame.area;
    }
  }
  if (selected === old) return;
  access.selected = selected;
  if (old) sendToPlayer(tabId, old, { kind: 'partyState', active: false });
  const room = rooms.get(tabId);
  if (room) {
    if (room.control.waitingLocal) {
      room.control.waitingLocal = false;
      void send(room, { t: 'buf', on: false, time: room.control.bufferAt }, playbackStamp(room));
    }
    room.control.lastTick = 0;
    room.control.cdPendingUntil = 0;
    cancelCountdown(room);
  }
  if (selected) {
    const active = !!room?.ready && live(room);
    sendToPlayer(tabId, selected, { kind: 'partyState', active });
    if (active) flushVideo(room);
  }
  panelEvent(tabId, { type: 'video', hasVideo: !!selected });
}

function player(tabId, command) {
  const access = playerAccess.get(tabId);
  if (!access) return;
  if (command.kind === 'whoHasVideo') {
    for (const frame of access.documents.values()) sendToPlayer(tabId, frame, command);
    return;
  }
  if (access.selected && controls.has(command.kind)) sendToPlayer(tabId, access.selected, command);
}

function messageFrame(sender) {
  if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) ||
      !Number.isInteger(sender.frameId) || !sender.documentId || sender.documentLifecycle !== 'active') return null;
  const access = playerAccess.get(sender.tab.id);
  const frame = access?.documents.get(sender.frameId);
  return frame?.documentId === sender.documentId ? { access, frame } : null;
}

function validVideoEvent(msg) {
  if (!videoEvents.has(msg.action)) return false;
  if (msg.action === 'blocked') return Object.keys(msg).length === 3;
  if (!playTime(msg.time)) return false;
  if (msg.action === 'tick') return Object.keys(msg).length === 6 && isBool(msg.paused) && playTime(msg.dur);
  if (msg.action === 'seek') return Object.keys(msg).length === 5 && isBool(msg.paused);
  return Object.keys(msg).length === 4;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.to !== 'top' || !['playerDiscovery', 'videoEvent', 'shortcut'].includes(msg.kind)) return;
  const matched = messageFrame(sender);
  if (!matched) return;
  const { access, frame } = matched;
  const tabId = sender.tab.id;
  if (msg.kind === 'playerDiscovery') {
    if (Object.keys(msg).length !== 3 || !Number.isSafeInteger(msg.area) || msg.area < 0 || msg.area > 100000000) return;
    frame.area = msg.area;
    updateSelection(tabId, access);
    if (access.selected === frame) {
      const room = rooms.get(tabId);
      sendToPlayer(tabId, frame, { kind: 'partyState', active: !!room?.ready && live(room) });
    }
    return;
  }
  const room = rooms.get(tabId);
  if (access.selected !== frame || !room?.ready || !live(room)) return;
  if (msg.kind === 'shortcut') {
    if (msg.k === 'Enter' && Object.keys(msg).length === 3) openPartyPanel(sender.tab, 'chat');
  } else if (validVideoEvent(msg)) playerEvent(room, msg);
});
