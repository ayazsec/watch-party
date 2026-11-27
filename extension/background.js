// Otaq trafiki və video frame-ləri üçün service worker.
importScripts('mqtt-lite.js', 'protocol.js', 'room-control.js', 'player-access.js', 'panel-router.js');

const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081',
];
const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
const ROOM_TTL = 12 * 60 * 60 * 1000;
const CLOCK_MARGIN = 2 * 60 * 1000;
const rooms = new Map(); // tabId -> room
const videoTabs = new Set();
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function decode64(value, length) {
  if (typeof value !== 'string' || value.length !== Math.ceil(length * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return bytes.length === length && b64(bytes) === value ? bytes : null;
}

function parseInvite(code) {
  if (typeof code !== 'string' || code.length !== 168) return null;
  const [version, id, secret, expires, hostId] = code.split('.');
  if (version !== 'v4' || !/^\d{10}$/.test(expires)) return null;
  const roomId = decode64(id, 16);
  const inviteSecret = decode64(secret, 32);
  const hostPublic = decode64(hostId, 65);
  const expiresAt = Number(expires) * 1000;
  if (expiresAt <= Date.now() || expiresAt > Date.now() + ROOM_TTL + CLOCK_MARGIN) return null;
  return roomId && inviteSecret && hostPublic?.[0] === 4 ? { roomId, inviteSecret, expiresAt, hostId, hostPublic, topic: 'birlikde-izle/v4/' + id } : null;
}

function newCode(hostId) {
  return ['v4', b64(crypto.getRandomValues(new Uint8Array(16))), b64(crypto.getRandomValues(new Uint8Array(32))),
    Math.floor((Date.now() + ROOM_TTL) / 1000), hostId].join('.');
}

async function deriveKey({ roomId, inviteSecret, expiresAt, hostId }) {
  const key = await crypto.subtle.importKey('raw', inviteSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: roomId, info: te.encode('birlikde-izle/v4/aes-gcm|' + expiresAt + '|' + hostId),
  }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function gcm(room, iv) {
  return { name: 'AES-GCM', iv, additionalData: room.aad, tagLength: 128 };
}

async function seal(room, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(gcm(room, iv), room.key, te.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return out;
}
async function open(room, u8) {
  try {
    const pt = await crypto.subtle.decrypt(gcm(room, u8.subarray(0, 12)), room.key, u8.slice(12));
    return JSON.parse(td.decode(pt));
  } catch (e) { return null; }
}

function toTab(tabId, event) {
  const room = rooms.get(tabId);
  if (event.type === 'expired') panelEvent(tabId, event);
  else if (room) receiveRoomEvent(room, event);
}
const memberCount = (room) => room.members.size + 1;
const storageKey = (tabId) => 'room:' + tabId;
const current = (room) => rooms.get(room.tabId) === room;
const live = (room) => current(room) && Date.now() < room.expiresAt;

function persist(room) {
  if (!current(room)) return Promise.resolve();
  return chrome.storage.session.set({ [storageKey(room.tabId)]: {
    tabId: room.tabId, code: room.code, name: room.name, role: room.role,
    identity: room.identity.saved, seq: room.seq, replay: [...room.replay], stats: room.stats,
    control: { history: room.control.history, destination: room.control.destination, order: [...room.control.order] },
  } });
}

function enqueue(room, work) {
  if (room.queued >= 64) return Promise.resolve();
  room.queued++;
  const result = room.queue.then(work).catch(() => {}).finally(() => { room.queued--; });
  room.queue = result;
  return result;
}

function send(room, data) {
  if (!validData(data) || (HOST_ONLY.has(data.t) && room.myId !== room.hostId) || !live(room) || !room.clients.length) return Promise.resolve();
  return enqueue(room, () => publish(room, data));
}

async function publish(room, data, leaving = false) {
  const now = Date.now();
  if ((!leaving && !live(room)) || now >= room.expiresAt || room.seq >= MAX_SENDS) return;
  room.sendBudget = Math.min(32, room.sendBudget + (now - room.budgetAt) * 0.016);
  room.budgetAt = now;
  if (room.sendBudget < 1 && !leaving) return;
  room.sendBudget--;
  const fields = [++room.seq, now, room.myId, room.name, data];
  const sig = new Uint8Array(await crypto.subtle.sign(SIGNATURE, room.identity.key, signedBytes(room, fields)));
  const payload = await seal(room, [...fields, b64(sig)]);
  await persist(room);
  if ((leaving || live(room)) && Date.now() < room.expiresAt) {
    for (const client of room.clients) client.publish(room.topic, payload);
  }
}

async function onIncoming(room, payload) {
  if (!live(room)) return;
  const m = await verifyEnvelope(room, await open(room, payload));
  if (!m || !live(room)) return;
  const { key, seq, ...message } = m;
  const previous = room.replay.get(m.from);
  const next = advanceReplay(previous, seq);
  if (!next) return;
  const lane = ORDERED_LANES[m.t];
  const orderKey = lane ? m.from + '|' + lane : null;
  const order = orderKey ? room.control.order.get(orderKey) : null;
  if (orderKey && seq <= (order || 0)) return;
  if (orderKey) room.control.order.set(orderKey, seq);
  room.replay.set(m.from, next);
  try {
    await persist(room);
  } catch {
    if (orderKey && order != null) room.control.order.set(orderKey, order);
    else if (orderKey) room.control.order.delete(orderKey);
    if (previous) room.replay.set(m.from, previous);
    else room.replay.delete(m.from);
    return;
  }
  if (!live(room)) return;
  room.verifyKeys.set(m.from, key);
  const known = room.members.get(m.from);
  if (m.t === 'bye') {
    if (!known || seq < known.seq) return;
    room.members.delete(m.from);
    toTab(room.tabId, { type: 'members', n: memberCount(room) });
    toTab(room.tabId, { type: 'msg', m: { ...message, seq } });
    await persist(room);
    return;
  }
  if (!known && seq < next.high) return;
  room.members.set(m.from, { name: m.n, last: Date.now(), seq: next.high });
  if (!known) toTab(room.tabId, { type: 'members', n: memberCount(room) });
  if (m.t === 'hello') void send(room, { t: 'here' });
  room.gotAnswer = true;
  if (m.t === 'ping' || (m.t === 'here' && known)) return;
  toTab(room.tabId, { type: 'msg', m: { ...message, seq } });
  if (['chat', 'where', 'video', 'cd', 'buf', 'react'].includes(m.t)) await persist(room);
}

async function connectBroker(room, url) {
  if (!live(room)) return;
  const client = new MqttLite(url, 'bi-' + rnd(8), room.topic);
  room.sockets.add(client);
  let retryTimer;
  const retry = () => {
    room.sockets.delete(client);
    room.clients = room.clients.filter((other) => other !== client);
    if (!live(room) || retryTimer) return;
    if (!room.clients.length && room.ready) toTab(room.tabId, { type: 'status', text: 'Bağlantı kəsildi, yenidən qoşulur…' });
    retryTimer = setTimeout(() => {
      room.retries.delete(retryTimer);
      void connectBroker(room, url);
    }, 3000);
    room.retries.add(retryTimer);
  };
  client.onmessage = (topic, payload) => {
    if (live(room) && topic === room.topic && payload.length >= 28 && payload.length <= MAX_CIPHERTEXT) {
      void enqueue(room, () => onIncoming(room, payload));
    }
  };
  client.onclose = retry;
  try {
    await client.connect();
  } catch {
    retry();
    return;
  }
  if (!live(room)) return client.end();
  const recovered = room.ready && room.clients.length === 0;
  room.clients.push(client);
  if (recovered) {
    toTab(room.tabId, { type: 'status', text: '' });
    void send(room, { t: 'hello' });
  }
}

function heartbeat(room) {
  if (!live(room)) return;
  void send(room, { t: 'ping' });
  measureLatency(room);
  const now = Date.now();
  for (const [id, member] of room.members) {
    if (now - member.last <= 65000) continue;
    room.members.delete(id);
    toTab(room.tabId, { type: 'msg', m: { t: 'bye', from: id, n: member.name } });
    toTab(room.tabId, { type: 'members', n: memberCount(room) });
  }
}

const starting = new Map();

async function startRoom(tabId, state, restoring = false) {
  const { name, role } = state;
  if (!isName(name) || !['host', 'guest'].includes(role)) return { ok: false, error: 'Adı və v4 dəvətini yoxla. Dəvətin müddəti bitmiş ola bilər.' };
  if (starting.has(tabId) || rooms.has(tabId)) return { ok: false, error: 'Bu tabda artıq otaq açıqdır.' };
  const pending = {};
  starting.set(tabId, pending);
  try {
    const identity = await senderIdentity(state.identity);
    const code = role === 'host' && !restoring ? newCode(identity.id) : state.code;
    const invite = parseInvite(code);
    if (!invite || (role === 'host' && invite.hostId !== identity.id)) {
      return { ok: false, error: 'Dəvət yanlışdır və ya müddəti bitib.' };
    }
    const [key, hostKey] = await Promise.all([
      deriveKey(invite),
      crypto.subtle.importKey('raw', invite.hostPublic, SIGNING, false, ['verify']),
    ]);
    if (starting.get(tabId) !== pending) return { ok: false };
    const room = {
      tabId, code, name, role, identity, myId: identity.id, key, hostId: invite.hostId, topic: invite.topic, expiresAt: invite.expiresAt,
      aad: te.encode('v4|' + invite.topic),
      clients: [], sockets: new Set(), retries: new Set(), members: new Map(),
      ready: restoring, gotAnswer: false, queue: Promise.resolve(), queued: 0,
      verifyKeys: new Map([[invite.hostId, hostKey]]), replay: new Map(state.replay), seq: state.seq || 0, sendBudget: 32, budgetAt: Date.now(),
      control: roomControl(state.control),
      stats: state.stats || { start: Date.now(), watched: 0, msgs: 0, waits: 0, reacts: {} },
    };
    rooms.set(tabId, room);
    room.expiryTimer = setTimeout(() => {
      if (!current(room)) return;
      toTab(tabId, { type: 'expired' });
      leaveRoom(tabId, true);
    }, room.expiresAt - Date.now());
    await Promise.all(BROKERS.map((url) => connectBroker(room, url)));
    if (!live(room)) return { ok: false };
    if (!room.clients.length && !restoring) {
      leaveRoom(tabId, true);
      return { ok: false, error: 'Serverə qoşulmaq alınmadı. Bağlantını yoxla və yenidən cəhd et.' };
    }
    room.ready = true;
    if (!restoring) logLine(room, 'system', role === 'host' ? 'Otaq hazırdır. Dəvəti dostuna göndər.' : 'Otağa qoşuldun.');
    player(tabId, { kind: 'partyState', active: true });
    player(tabId, { kind: 'whoHasVideo' });
    try { await persist(room); }
    catch { leaveRoom(tabId, true); return { ok: false, error: 'Otaq vəziyyətini saxlamaq alınmadı.' }; }
    if (!live(room)) return { ok: false };
    void send(room, { t: 'hello' });
    room.timer = setInterval(() => heartbeat(room), 20000);
    if (role === 'guest' && !restoring) {
      room.emptyTimer = setTimeout(() => {
        if (live(room) && !room.gotAnswer) toTab(tabId, { type: 'empty' });
      }, 6000);
    }
    return { ok: true, code, role, name, myId: room.myId, n: memberCount(room) };
  } finally {
    if (starting.get(tabId) === pending) starting.delete(tabId);
  }
}

function leaveRoom(tabId, silent) {
  starting.delete(tabId);
  const room = rooms.get(tabId);
  if (!room) return;
  rooms.delete(tabId);
  cancelCountdown(room);
  player(tabId, { kind: 'partyState', active: false });
  clearInterval(room.timer);
  clearTimeout(room.expiryTimer);
  clearTimeout(room.emptyTimer);
  for (const timer of room.retries) clearTimeout(timer);
  const close = () => { for (const socket of room.sockets) socket.end(); };
  if (silent) close();
  else room.queue.then(() => publish(room, { t: 'bye' }, true)).catch(() => {}).finally(close);
  void chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
}

const startup = Promise.all([chrome.storage.session.get(null), accessStartup]).then(async ([state]) => {
  await Promise.all(Object.entries(state).map(async ([key, data]) => {
    if (key === 'rooms') return chrome.storage.session.remove(key);
    if (!key.startsWith('room:')) return;
    try {
      await chrome.tabs.get(data.tabId);
      const result = await startRoom(data.tabId, data, true);
      if (result.ok) return;
    } catch {}
    await chrome.storage.session.remove(key);
  }));
}).catch(() => {});

chrome.tabs.onRemoved.addListener((tabId) => {
  videoTabs.delete(tabId);
  shortcuts.delete(tabId);
  if (starting.has(tabId)) leaveRoom(tabId);
  else void startup.then(() => leaveRoom(tabId));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' && videoTabs.delete(tabId)) panelEvent(tabId, { type: 'video', hasVideo: false });
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  const tab = sender.tab;
  if (sender.id !== chrome.runtime.id || !Number.isInteger(tab?.id) || msg?.to !== 'top') return;
  if (msg.kind === 'shortcut' && msg.k === 'Enter' && rooms.get(tab.id)?.ready) {
    openPartyPanel(tab, 'chat');
    return;
  }
  void startup.then(() => {
    const room = rooms.get(tab.id);
    if (msg.kind === 'getState') {
      void chrome.tabs.sendMessage(tab.id, { to: 'frames', kind: 'partyState', active: !!room?.ready },
        { frameId: sender.frameId }).catch(() => {});
      return;
    }
    if (msg.kind !== 'videoEvent') return;
    if (msg.action === 'found') {
      if (!videoTabs.has(tab.id)) {
        videoTabs.add(tab.id);
        panelEvent(tab.id, { type: 'video', hasVideo: true });
      }
      if (room?.ready) player(tab.id, { kind: 'partyState', active: true });
      return;
    }
    if (room?.ready && live(room)) playerEvent(room, msg);
  }).catch(() => {});
});

chrome.action.onClicked.addListener((tab) => {
  openPartyPanel(tab);
  if (Number.isInteger(tab.id)) void activatePlayer(tab.id).catch(() => {});
});
