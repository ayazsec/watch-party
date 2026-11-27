// Extension-only long-lived connections, bound to the active tab of their window.
const panelUrl = chrome.runtime.getURL('panel.html');
const panels = new Set();
const shortcuts = new Map();

function emitPanel(panel, data) {
  if (!panels.has(panel)) return;
  try { panel.port.postMessage({ ...data, generation: panel.generation }); }
  catch { panels.delete(panel); }
}

function panelEvent(tabId, event) {
  for (const panel of panels) {
    if (panel.tabId === tabId) emitPanel(panel, { kind: 'event', event });
  }
}

function roomForPanel(room) {
  if (!room?.ready || !live(room)) return null;
  return {
    name: room.name, role: room.role, code: room.code, n: memberCount(room),
    history: room.control.history, destination: room.control.destination,
    online: room.clients.length > 0, expiresAt: room.expiresAt,
  };
}

function playerAvailable(tabId) { return !!selectedPlayer(tabId); }

function snapshot(panel, tab) {
  const room = rooms.get(tab.id);
  emitPanel(panel, {
    kind: 'snapshot', room: roomForPanel(room), origin: shareableOrigin(tab.url), hasVideo: playerAvailable(tab.id),
    iframeOrigins: playerAccess.get(tab.id)?.candidates || [],
  });
}

async function panelTab(panel, tabId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId: panel.windowId });
  return tab?.id === tabId ? tab : null;
}

async function bindPanel(panel, data) {
  if (!Number.isInteger(data.windowId) || !Number.isInteger(data.tabId)) return;
  const generation = data.generation;
  panel.generation = generation;
  panel.tabId = null;
  const [context] = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], documentIds: [panel.port.sender.documentId] });
  if (!context || (context.windowId >= 0 && context.windowId !== data.windowId) || panel.generation !== generation) return;
  panel.windowId = data.windowId;
  const tab = await panelTab(panel, data.tabId);
  if (!tab || panel.generation !== generation || !panels.has(panel)) return;
  panel.tabId = tab.id;
  snapshot(panel, tab);
  const shortcut = shortcuts.get(tab.id);
  if (shortcut) {
    if (Date.now() <= shortcut.until) emitPanel(panel, { kind: 'event', event: { type: 'focus', target: shortcut.target } });
    shortcuts.delete(tab.id);
  }
  player(tab.id, { kind: 'whoHasVideo' });
  void refreshPlayers(tab.id);
}

async function panelCommand(panel, data, tab) {
  const room = rooms.get(tab.id);
  switch (data.kind) {
    case 'snapshot': return { refresh: true };
    case 'iframe':
      if (await approveFrame(tab.id, data.origin)) return { refresh: true };
      return { error: 'Bu iframe üçün icazə və ya aktiv tab dəyişib.' };
    case 'create': case 'join': {
      if (!isName(data.name)) return { error: 'Əvvəl adını yaz.' };
      const role = data.kind === 'create' ? 'host' : 'guest';
      const result = await startRoom(tab.id, { role, name: data.name.trim(), code: data.code });
      if (!result.ok) return { error: result.error || 'Otaq açılmadı.' };
      return { refresh: true };
    }
    case 'leave': {
      const stats = room ? { ...room.stats, end: Date.now() } : null;
      leaveRoom(tab.id);
      return { refresh: true, stats };
    }
  }
  if (!room?.ready || !live(room)) return { error: 'Otaq artıq aktiv deyil.', refresh: true };
  if (data.kind !== 'go' && !room.clients.length) return { error: 'Broker bağlantısı bərpa olunur.' };
  const control = room.control;
  switch (data.kind) {
    case 'chat':
      if (!localChat(room, data.text)) return { error: 'Mesajın uzunluğunu yoxla.' };
      break;
    case 'typing':
      if (Date.now() - (control.lastTyping || 0) > 2000) {
        control.lastTyping = Date.now();
        void send(room, { t: 'typing' });
      }
      break;
    case 'reaction':
      if (!REACTIONS.includes(data.emoji)) break;
      control.reactTimes = (control.reactTimes || []).filter((time) => Date.now() - time < 1000);
      if (control.reactTimes.length >= 3) break;
      control.reactTimes.push(Date.now());
      void send(room, { t: 'react', e: data.emoji });
      reaction(room, data.emoji);
      room.stats.reacts[data.emoji] = (room.stats.reacts[data.emoji] || 0) + 1;
      break;
    case 'countdown':
      if (!playerAvailable(tab.id)) return { error: 'Əvvəl videonu aç.' };
      control.cdPendingUntil = Date.now() + 3000;
      player(tab.id, { kind: 'cdPrep' });
      break;
    case 'jump':
      if (!playTime(data.time) || (control.duration && data.time > control.duration)) return { error: 'Bu vaxt videonun xaricindədir.' };
      control.waiting.clear();
      cancelCountdown(room);
      applyOrQueueVideo(room, { action: 'seek', time: data.time });
      sendCommand(room, { t: 'video', action: 'seek', time: data.time });
      logLine(room, 'system', videoLine('Sən', 'seek', data.time));
      break;
    case 'share': {
      const url = shareableOrigin(tab.url);
      if (room.role !== 'host' || !url || url !== data.origin) return { error: 'Paylaşılacaq HTTPS ünvanını yenidən yoxla.', refresh: true };
      void send(room, { t: 'where', url });
      logLine(room, 'system', 'Paylaşıldı · ' + url);
      break;
    }
    case 'go': {
      const url = safeDestination(control.destination);
      if (!url || url !== data.url) return { error: 'Paylaşılan ünvan dəyişib.', refresh: true };
      await chrome.tabs.update(tab.id, { url });
      break;
    }
  }
  return {};
}

chrome.runtime.onConnect.addListener((port) => {
  const { sender } = port;
  if (port.name !== 'watch-party-panel' || sender?.id !== chrome.runtime.id ||
      sender.url !== panelUrl || !sender.documentId || sender.tab) return;
  const panel = { port };
  panels.add(panel);
  port.onDisconnect.addListener(() => panels.delete(panel));
  port.onMessage.addListener((data) => {
    if (!data || !Number.isSafeInteger(data.generation)) return;
    void (async () => {
      await startup;
      if (!panels.has(panel)) return;
      if (data.kind === 'bind') { await bindPanel(panel, data); return; }
      const { tabId, generation } = panel;
      if (generation !== data.generation || !Number.isInteger(tabId)) return;
      const tab = await panelTab(panel, tabId);
      if (!tab || panel.generation !== generation || panel.tabId !== tabId) return;
      const result = await panelCommand(panel, data, tab);
      if (panel.generation !== generation || panel.tabId !== tabId) return;
      if (result.refresh) {
        const active = await panelTab(panel, tabId);
        if (active && panel.generation === generation && panel.tabId === tabId) snapshot(panel, active);
      }
      if (panel.generation === generation && panel.tabId === tabId) emitPanel(panel, { kind: 'result', id: data.id, result });
    })().catch(() => emitPanel(panel, { kind: 'result', id: data.id, result: { error: 'Əməliyyat alınmadı.' } }));
  });
});

function openPartyPanel(tab, focus) {
  if (!Number.isInteger(tab?.id)) return;
  if (focus) {
    shortcuts.set(tab.id, { target: focus, until: Date.now() + 5000 });
    panelEvent(tab.id, { type: 'focus', target: focus });
  }
  void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'chat' && command !== 'reactions') return;
  openPartyPanel(tab, command);
  if (Number.isInteger(tab?.id)) void activatePlayer(tab.id).catch(() => {});
});
