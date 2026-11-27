// Injection is limited to explicitly activated tabs and approved iframe origins.
const playerAccess = new Map();
const accessKey = (tabId) => 'player:' + tabId;
const mainOrigin = (value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
};

function hostPattern(origin) {
  const url = new URL(origin);
  return url.protocol + '//' + url.hostname + '/*';
}

function saveAccess(tabId, access) {
  return chrome.storage.session.set({ [accessKey(tabId)]: { origin: access.origin, optional: [...access.optional] } });
}

function makeAccess(origin, optional = []) {
  return { origin, optional: new Set(optional), documents: new Map(), candidates: [] };
}

const accessStartup = chrome.storage.session.get(null).then((state) => {
  for (const [key, item] of Object.entries(state)) {
    if (!/^player:\d+$/.test(key) || !mainOrigin(item?.origin) || !Array.isArray(item.optional)) continue;
    playerAccess.set(Number(key.slice(7)), makeAccess(item.origin, item.optional.filter(mainOrigin)));
  }
}).catch(() => {});

function clearAccess(tabId) {
  const access = playerAccess.get(tabId);
  if (!access) return;
  access.documents.clear();
  updateSelection(tabId, access);
  playerAccess.delete(tabId);
  void chrome.storage.session.remove(accessKey(tabId)).catch(() => {});
  panelEvent(tabId, { type: 'iframe-options', origins: [] });
}

function frameOrigin(frame, frames) {
  for (let i = 0; frame && i < frames.size; i++) {
    const origin = mainOrigin(frame.url);
    if (origin || !/^about:(blank|srcdoc)$/.test(frame.url)) return origin;
    frame = frames.get(frame.parentFrameId);
  }
  return null;
}

async function refreshPlayers(tabId) {
  const access = playerAccess.get(tabId);
  if (!access) return;
  if (access.refresh) {
    access.refreshAgain = true;
    return access.refresh;
  }
  access.refresh = (async () => {
    do {
      access.refreshAgain = false;
      await injectPlayers(tabId, access);
    } while (access.refreshAgain && playerAccess.get(tabId) === access);
  })().catch(() => {}).finally(() => { access.refresh = null; });
  return access.refresh;
}

async function injectPlayers(tabId, access) {
  const tab = await chrome.tabs.get(tabId);
  if (playerAccess.get(tabId) !== access) return;
  if (mainOrigin(tab.url) !== access.origin) {
    clearAccess(tabId);
    return;
  }
  const entries = await chrome.webNavigation.getAllFrames({ tabId });
  if (!entries?.length || playerAccess.get(tabId) !== access) return;
  const frames = new Map(entries.filter((frame) => frame.documentLifecycle === 'active').map((frame) => [frame.frameId, frame]));
  if (mainOrigin(frames.get(0)?.url) !== access.origin) return;
  const candidates = new Set();
  const eligible = new Map();
  for (const [frameId, frame] of frames) {
    if (frame.errorOccurred || !frame.documentId) continue;
    const origin = frameOrigin(frame, frames);
    if (!origin) continue;
    if (origin !== access.origin) {
      if (!access.optional.has(origin) || !await chrome.permissions.contains({ origins: [hostPattern(origin)] })) {
        candidates.add(origin);
        continue;
      }
    }
    eligible.set(frameId, { documentId: frame.documentId, origin });
  }
  if (playerAccess.get(tabId) !== access) return;
  access.candidates = [...candidates].sort().slice(0, 30);
  panelEvent(tabId, { type: 'iframe-options', origins: access.candidates });
  for (const [frameId, old] of access.documents) {
    if (eligible.get(frameId)?.documentId !== old.documentId) access.documents.delete(frameId);
  }
  updateSelection(tabId, access);
  await Promise.all([...eligible].map(async ([frameId, frame]) => {
    if (access.documents.get(frameId)?.documentId === frame.documentId) return;
    access.documents.set(frameId, frame);
    try {
      await chrome.scripting.executeScript({ target: { tabId, documentIds: [frame.documentId] }, files: ['video.js'] });
      if (playerAccess.get(tabId) === access && access.documents.get(frameId) === frame) {
        sendToPlayer(tabId, frame, { kind: 'whoHasVideo' });
      }
    } catch {
      if (access.documents.get(frameId) === frame) {
        access.documents.delete(frameId);
        updateSelection(tabId, access);
      }
    }
  }));
}

async function activatePlayer(tabId) {
  await accessStartup;
  const tab = await chrome.tabs.get(tabId);
  const origin = mainOrigin(tab.url);
  if (!origin) return;
  const existing = playerAccess.get(tabId);
  if (existing?.origin !== origin) {
    const access = makeAccess(origin);
    if (existing) clearAccess(tabId);
    playerAccess.set(tabId, access);
    await saveAccess(tabId, access);
  }
  await refreshPlayers(tabId);
}

async function approveFrame(tabId, origin) {
  const access = playerAccess.get(tabId);
  if (!access || !access.candidates.includes(origin) ||
      !await chrome.permissions.contains({ origins: [hostPattern(origin)] })) return false;
  if (playerAccess.get(tabId) !== access) return false;
  access.optional.add(origin);
  await saveAccess(tabId, access);
  await refreshPlayers(tabId);
  return true;
}

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url, documentLifecycle }) => {
  if (documentLifecycle !== 'active') return;
  void accessStartup.then(() => {
    const access = playerAccess.get(tabId);
    if (!access) return;
    if (frameId === 0 && mainOrigin(url) !== access.origin) { clearAccess(tabId); return; }
    if (frameId === 0) access.documents.clear();
    else access.documents.delete(frameId);
    updateSelection(tabId, access);
  });
});

chrome.webNavigation.onCompleted.addListener(({ tabId, documentLifecycle }) => {
  if (documentLifecycle === 'active') void accessStartup.then(() => refreshPlayers(tabId));
});

chrome.permissions.onRemoved.addListener(() => {
  void accessStartup.then(() => { for (const tabId of playerAccess.keys()) void refreshPlayers(tabId); });
});

chrome.tabs.onRemoved.addListener((tabId) => { void accessStartup.then(() => clearAccess(tabId)); });
