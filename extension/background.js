// Otaq trafiki və video frame-ləri üçün service worker.
importScripts('mqtt-lite.js');

const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081',
];
const te = new TextEncoder();
const td = new TextDecoder();
const ROOM_TTL = 12 * 60 * 60 * 1000;
const CLOCK_MARGIN = 2 * 60 * 1000;
const rooms = new Map(); // tabId -> room

const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function decode64(value, length) {
  if (typeof value !== 'string' || value.length !== Math.ceil(length * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return bytes.length === length && b64(bytes) === value ? bytes : null;
}

function parseInvite(code) {
  if (typeof code !== 'string' || code.length !== 80) return null;
  const [version, id, secret, expires] = code.split('.');
  if (version !== 'v4' || !/^\d{10}$/.test(expires)) return null;
  const roomId = decode64(id, 16);
  const inviteSecret = decode64(secret, 32);
  const expiresAt = Number(expires) * 1000;
  if (expiresAt <= Date.now() || expiresAt > Date.now() + ROOM_TTL + CLOCK_MARGIN) return null;
  return roomId && inviteSecret ? { roomId, inviteSecret, expiresAt, topic: 'birlikde-izle/v4/' + id } : null;
}

function newCode() {
  return ['v4', b64(crypto.getRandomValues(new Uint8Array(16))), b64(crypto.getRandomValues(new Uint8Array(32))),
    Math.floor((Date.now() + ROOM_TTL) / 1000)].join('.');
}

async function deriveKey({ roomId, inviteSecret, expiresAt }) {
  const key = await crypto.subtle.importKey('raw', inviteSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: roomId, info: te.encode('birlikde-izle/v4/aes-gcm|' + expiresAt),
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

function toTab(tabId, ev) {
  chrome.tabs.sendMessage(tabId, { to: 'top', kind: 'room:event', ev }, { frameId: 0 }).catch(() => {});
}
const memberCount = (room) => room.members.size + 1;
const persist = () => {
  const list = [...rooms.values()].map((r) => ({ tabId: r.tabId, code: r.code, name: r.name, role: r.role, myId: r.myId }));
  chrome.storage.session.set({ rooms: list }).catch(() => {});
};

async function send(room, obj) {
  if (Date.now() >= room.expiresAt) return;
  obj.mid = rnd(8); obj.from = room.myId; obj.n = room.name;
  room.seen.add(obj.mid);
  const payload = await seal(room, obj);
  room.clients.forEach((c) => { try { c.publish(room.topic, payload); } catch (e) {} });
}

async function onIncoming(room, u8) {
  if (Date.now() >= room.expiresAt) return;
  const m = await open(room, u8);
  if (!m || m.from === room.myId || !m.mid || room.seen.has(m.mid)) return;
  room.seen.add(m.mid);
  if (room.seen.size > 500) room.seen = new Set([...room.seen].slice(-250));

  const known = room.members.has(m.from);
  if (m.t === 'bye') {
    if (!known) return;
    room.members.delete(m.from);
    toTab(room.tabId, { type: 'members', n: memberCount(room) });
    toTab(room.tabId, { type: 'msg', m });
    return;
  }
  room.members.set(m.from, { name: m.n, last: Date.now() });
  if (!known) toTab(room.tabId, { type: 'members', n: memberCount(room) });
  if (m.t === 'hello') send(room, { t: 'here' });
  if (m.t === 'here' || m.t === 'hello') room.gotAnswer = true;
  if (m.t === 'ping') return;
  if (m.t === 'here' && known) return;
  toTab(room.tabId, { type: 'msg', m });
}

async function connectBroker(room, url) {
  // Brauzer qəfil bağlansa, server bizim yerimizə "çıxdı" mesajı göndərir (eyni mid → bir dəfə göstərilir)
  const will = { topic: room.topic, payload: await seal(room, { t: 'bye', mid: room.willMid, from: room.myId, n: room.name }) };
  const c = new MqttLite({ url, clientId: 'bi-' + rnd(6), keepalive: 30, will });
  c.onmessage = (topic, payload) => { if (rooms.get(room.tabId) === room) onIncoming(room, payload); };
  c.onclose = () => {
    room.clients = room.clients.filter((x) => x !== c);
    if (rooms.get(room.tabId) !== room) return;
    if (!room.clients.length) toTab(room.tabId, { type: 'status', text: 'Bağlantı kəsildi, yenidən qoşulur...' });
    setTimeout(() => { if (rooms.get(room.tabId) === room) connectBroker(room, url).catch(() => {}); }, 3000);
  };
  await c.connect(10000);
  if (rooms.get(room.tabId) !== room) { c.end(); return; }
  c.subscribe(room.topic);
  const wasEmpty = room.clients.length === 0;
  room.clients.push(c);
  if (wasEmpty && room.ready) toTab(room.tabId, { type: 'status', text: '' });
}

async function startRoom(tabId, { code, name, role, myId }, restoring) {
  const invite = parseInvite(code);
  if (!invite) return { ok: false, error: 'Dəvət yanlışdır və ya müddəti bitib.' };
  leaveRoom(tabId, true);
  const room = {
    tabId, code, name, role, myId: myId || rnd(6), willMid: rnd(8),
    key: await deriveKey(invite), topic: invite.topic, expiresAt: invite.expiresAt, aad: te.encode('v4|' + invite.topic),
    clients: [], members: new Map(), seen: new Set(), ready: false, gotAnswer: false,
    stats: { start: Date.now(), watched: 0, msgs: 0, waits: 0, reacts: {} },
  };
  rooms.set(tabId, room);
  room.expiryTimer = setTimeout(() => {
    if (rooms.get(tabId) !== room) return;
    toTab(tabId, { type: 'expired' });
    leaveRoom(tabId, true);
  }, room.expiresAt - Date.now());
  const results = await Promise.allSettled(BROKERS.map((u) => connectBroker(room, u)));
  if (rooms.get(tabId) !== room) return { ok: false };
  if (!room.clients.length) {
    leaveRoom(tabId, true);
    return { ok: false, error: 'Heç bir serverə qoşulmaq alınmadı. İnterneti yoxla və yenidən cəhd et.' };
  }
  room.ready = true;
  persist();
  send(room, { t: 'hello' });
  room.timer = setInterval(() => {
    send(room, { t: 'ping' });
    const now = Date.now();
    for (const [id, mem] of room.members) {
      if (now - mem.last > 65000) {
        room.members.delete(id);
        toTab(tabId, { type: 'msg', m: { t: 'bye', n: mem.name } });
        toTab(tabId, { type: 'members', n: memberCount(room) });
      }
    }
  }, 20000);
  if (role === 'guest' && !restoring) {
    setTimeout(() => { if (rooms.get(tabId) === room && !room.gotAnswer) toTab(tabId, { type: 'empty' }); }, 6000);
  }
  return { ok: true, code, role, name, myId: room.myId, n: memberCount(room), servers: room.clients.length, tried: results.length };
}

function leaveRoom(tabId, silent) {
  const room = rooms.get(tabId);
  if (!room) return;
  rooms.delete(tabId);
  clearInterval(room.timer);
  clearTimeout(room.expiryTimer);
  const done = () => room.clients.forEach((c) => c.end());
  if (silent) done(); else send(room, { t: 'bye' }).finally(() => setTimeout(done, 300));
  persist();
}

// SW yenidən başlasa, otaqları bərpa et
chrome.storage.session.get('rooms').then(({ rooms: list }) => {
  (list || []).forEach((r) => {
    chrome.tabs.get(r.tabId).then(() => startRoom(r.tabId, r, true)).catch(() => {});
  });
}).catch(() => {});

chrome.tabs.onRemoved.addListener((tabId) => leaveRoom(tabId));

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabId = sender.tab && sender.tab.id;
  if (tabId == null || !msg) return;

  // Frame-lər arası poçt
  if (msg.to === 'top') { chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => {}); return; }
  if (msg.to === 'frames') { chrome.tabs.sendMessage(tabId, msg).catch(() => {}); return; }

  // Otaq əmrləri (yalnız üst səhifədən)
  switch (msg.kind) {
    case 'room:create':
      startRoom(tabId, { code: newCode(), name: msg.name, role: 'host' }).then(reply, () => reply({ ok: false }));
      return true;
    case 'room:join':
      startRoom(tabId, { code: msg.code, name: msg.name, role: 'guest' }).then(reply, () => reply({ ok: false }));
      return true;
    case 'room:leave': {
      const r = rooms.get(tabId);
      const stats = r ? Object.assign({}, r.stats, { end: Date.now() }) : null;
      leaveRoom(tabId); reply({ ok: true, stats });
      return;
    }
    case 'room:stat': { // film gecəsi kartı üçün sayğaclar (səhifə yenilənsə də itmir)
      const r = rooms.get(tabId);
      if (!r) return;
      if (msg.key.startsWith('r:')) { const e = msg.key.slice(2); r.stats.reacts[e] = (r.stats.reacts[e] || 0) + 1; }
      else if (msg.key in r.stats) r.stats[msg.key] += msg.n || 1;
      return;
    }
    case 'room:send': {
      const room = rooms.get(tabId);
      if (room) send(room, msg.data);
      return;
    }
    case 'room:status': {
      const r = rooms.get(tabId);
      reply(r && r.ready ? { inRoom: true, code: r.code, role: r.role, name: r.name, myId: r.myId, n: memberCount(r) } : { inRoom: false });
      return;
    }
  }
});

chrome.action.onClicked.addListener((tab) => {
  chrome.tabs.sendMessage(tab.id, { to: 'top', kind: 'toggle' }, { frameId: 0 }).catch(() => {});
});
