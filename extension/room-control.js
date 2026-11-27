// Room and player behavior lives in the worker even when the side panel is closed.
const HISTORY_LIMIT = 120;
const who = (m) => m.n || 'Dost';

function roomControl(saved = {}) {
  return {
    history: (saved.history || []).slice(-HISTORY_LIMIT), destination: saved.destination || null,
    duration: 0, lastTick: 0, waiting: new Map(), resumeAt: 0, cdPendingUntil: 0,
    typing: new Map(), latSent: new Map(), rtts: [], oneWay: 0.4, order: new Map(saved.order),
    lastCommand: saved.lastCommand || null, pendingVideo: null,
  };
}

function formatTime(seconds) {
  const total = Math.floor(seconds || 0);
  const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}

function logLine(room, type, text, extras = {}) {
  const item = { type, text, at: Date.now(), ...extras };
  const history = room.control.history;
  history.push(item);
  if (history.length > HISTORY_LIMIT) history.shift();
  panelEvent(room.tabId, { type: 'line', item });
}

function applyVideo(room, action, time, paused) {
  player(room.tabId, { kind: 'apply', action, time, paused });
}

function flushVideo(room) {
  const pending = room.control.pendingVideo;
  if (!pending || !room.ready || !selectedPlayer(room.tabId)) return;
  room.control.pendingVideo = null;
  applyVideo(room, pending.action, pending.time, pending.paused);
}

function applyOrQueueVideo(room, { action, time, paused }) {
  const control = room.control;
  const previous = control.pendingVideo;
  if (action === 'seek' && paused == null && previous) {
    paused = previous.action === 'pause' ? true : previous.action === 'play' ? false : previous.paused;
  }
  control.pendingVideo = { action, time, paused };
  flushVideo(room);
}

function acceptCommand(room, { at, from }) {
  const last = room.control.lastCommand;
  if (last?.from === from) at = Math.max(at, last.at); // The receive lane already checked the sequence.
  else if (last && (at < last.at || (at === last.at && from < last.from))) return false;
  room.control.lastCommand = { at, from };
  return true;
}

function playbackStamp(room) {
  // A response follows the last command we saw, including when our clock runs behind.
  const now = Date.now();
  return Math.min(now + CLOCK_SKEW, Math.max(now, (room.control.lastCommand?.at ?? 0) + 1));
}

function sendCommand(room, data) {
  const at = playbackStamp(room);
  room.control.lastCommand = { at, from: room.myId };
  void send(room, data, at);
}

function countStat(room, key, delta = 1) {
  room.stats[key] += delta;
}

function playCountdown(room, time) {
  clearTimeout(room.control.countdown);
  room.control.pendingVideo = null;
  applyVideo(room, 'pause', time);
  room.control.countdownUntil = Date.now() + 3000;
  player(room.tabId, { kind: 'effect', effect: 'countdown' });
  panelEvent(room.tabId, { type: 'countdown' });
  room.control.countdown = setTimeout(() => {
    if (live(room)) applyVideo(room, 'play', time);
  }, 3000);
}

function reaction(room, emoji) {
  player(room.tabId, { kind: 'effect', effect: 'reaction', emoji });
  panelEvent(room.tabId, { type: 'reaction', emoji });
}

function localChat(room, text) {
  if (!validData({ t: 'chat', text })) return false;
  void send(room, { t: 'chat', text });
  logLine(room, 'chat', text, { name: room.name, me: true });
  countStat(room, 'msgs');
  return true;
}

function resumeIfReady(room) {
  const control = room.control;
  if (control.waiting.size === 0) {
    applyVideo(room, 'play', control.resumeAt);
    logLine(room, 'system', 'Hamı hazırdır. Davam edirik.');
  }
}

function receiveRoomEvent(room, event) {
  if (event.type === 'members') { panelEvent(room.tabId, event); return; }
  if (event.type === 'status') {
    panelEvent(room.tabId, { type: 'connection', text: event.text });
    logLine(room, 'system', event.text || 'Bağlantı bərpa olundu.');
    if (!event.text) player(room.tabId, { kind: 'whoHasVideo' });
    return;
  }
  if (event.type === 'empty') {
    logLine(room, 'system', 'Otaqda hələ başqa iştirakçı görünmür. Dəvəti yoxla.');
    return;
  }
  if (event.type !== 'msg') return;
  const m = event.m;
  const control = room.control;
  switch (m.t) {
    case 'hello': case 'here':
      logLine(room, 'system', who(m) + ' otaqdadır.');
      break;
    case 'bye':
      control.typing.delete(m.from);
      if (control.waiting.delete(m.from)) resumeIfReady(room);
      logLine(room, 'system', who(m) + ' otaqdan çıxdı.');
      break;
    case 'chat':
      control.typing.delete(m.from);
      logLine(room, 'chat', m.text, { name: who(m), me: false });
      countStat(room, 'msgs');
      break;
    case 'typing':
      control.typing.set(m.from, { name: who(m), until: Date.now() + 4000 });
      panelEvent(room.tabId, { type: 'typing', name: who(m) });
      break;
    case 'react':
      reaction(room, m.e);
      room.stats.reacts[m.e] = (room.stats.reacts[m.e] || 0) + 1;
      break;
    case 'cd':
      if (!acceptCommand(room, m)) break;
      logLine(room, 'system', who(m) + ' geri sayım başlatdı.');
      playCountdown(room, m.time);
      break;
    case 'where':
      if (room.role === 'host' || m.from !== room.hostId) break;
      control.destination = safeDestination(m.url);
      panelEvent(room.tabId, { type: 'destination', url: control.destination });
      break;
    case 'buf':
      if (m.at <= (control.lastCommand?.at ?? 0)) break;
      if (m.on) {
        if (!control.waiting.size) applyVideo(room, 'pause');
        control.waiting.set(m.from, who(m));
        control.resumeAt = m.time;
        logLine(room, 'system', who(m) + ' üçün yükləmə gözlənilir…');
        countStat(room, 'waits');
      } else if (control.waiting.delete(m.from)) {
        control.resumeAt = m.time;
        resumeIfReady(room);
      }
      break;
    case 'tick':
      if (room.role !== 'guest' || m.from !== room.hostId) break;
      if (m.at <= (control.lastCommand?.at ?? 0)) break;
      if (!control.waiting.size && !control.waitingLocal && Date.now() > (control.countdownUntil || 0)) {
        player(room.tabId, {
          kind: 'drift', target: m.time + (m.paused ? 0 : control.oneWay),
          hostPaused: m.paused, at: Date.now(),
        });
      }
      break;
    case 'lat':
      if (room.role === 'host') void send(room, { t: 'latr', id: m.id, for: m.from });
      break;
    case 'latr': {
      const sent = control.latSent.get(m.id);
      if (m.for !== room.myId || !sent) break;
      control.latSent.delete(m.id);
      control.rtts.push((Date.now() - sent) / 1000);
      if (control.rtts.length > 7) control.rtts.shift();
      const sorted = [...control.rtts].sort((a, b) => a - b);
      control.oneWay = Math.min(1.5, sorted[Math.floor(sorted.length / 2)] / 2);
      break;
    }
    case 'video':
      if (!acceptCommand(room, m)) break;
      control.waiting.clear();
      cancelCountdown(room);
      applyOrQueueVideo(room, m);
      logLine(room, 'system', videoLine(who(m), m.action, m.time));
      break;
  }
}

function cancelCountdown(room) {
  clearTimeout(room.control.countdown);
  room.control.countdownUntil = 0;
}

function videoLine(name, action, time) {
  const verb = action === 'play' ? 'oynatdı' : action === 'pause' ? 'dayandırdı' : 'vaxta keçdi';
  return name + ' · ' + verb + ' · ' + formatTime(time);
}

function playerEvent(room, msg) {
  const { action, time, paused } = msg;
  const control = room.control;
  if (action === 'blocked') {
    logLine(room, 'system', 'Chrome avtomatik oynatmanı blokladı. Pleyerdə bir dəfə Oynat düyməsinə bas.');
    return;
  }
  if (action === 'tick') {
    if (!playTime(time) || !isBool(paused)) return;
    const dur = playTime(msg.dur) ? msg.dur : 0;
    control.duration = dur;
    const now = Date.now();
    if (!paused && control.lastTick) countStat(room, 'watched', Math.min(6, (now - control.lastTick) / 1000));
    control.lastTick = now;
    if (room.role === 'host' && !control.waiting.size && !control.waitingLocal && now > (control.countdownUntil || 0)) {
      void send(room, { t: 'tick', time, paused, dur }, playbackStamp(room));
    }
    return;
  }
  if (!playTime(time)) return;
  if (action === 'cdTime') {
    if (Date.now() > control.cdPendingUntil) return;
    control.cdPendingUntil = 0;
    sendCommand(room, { t: 'cd', time });
    logLine(room, 'system', 'Geri sayım başladı.');
    playCountdown(room, time);
    return;
  }
  if (action === 'buffering' || action === 'ready') {
    const on = action === 'buffering';
    control.waitingLocal = on;
    control.bufferAt = time;
    void send(room, { t: 'buf', on, time }, playbackStamp(room));
    if (on) {
      logLine(room, 'system', 'Sənin videon yüklənir.');
      countStat(room, 'waits');
    }
    return;
  }
  if (!VIDEO_ACTIONS.includes(action)) return;
  control.waiting.clear();
  cancelCountdown(room);
  sendCommand(room, { t: 'video', action, time, paused });
  logLine(room, 'system', videoLine('Sən', action, time));
  panelEvent(room.tabId, { type: 'chips', on: action === 'pause' });
}

function measureLatency(room) {
  if (room.role !== 'guest' || !room.clients.length) return;
  const id = rnd(4);
  room.control.latSent.clear();
  room.control.latSent.set(id, Date.now());
  void send(room, { t: 'lat', id });
}

function safeDestination(input) {
  if (!textWithin(input, 2048)) return null;
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === input ? url.origin : null;
  } catch {
    return null;
  }
}

function shareableOrigin(input) {
  if (!textWithin(input, 8192)) return null;
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password ? safeDestination(url.origin) : null;
  }
  catch { return null; }
}
