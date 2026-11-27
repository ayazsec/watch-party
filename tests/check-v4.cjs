const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const copy = structuredClone;
const sleep = (time = 20) => new Promise((r) => setTimeout(r, time));
const wire = (type, body) => {
  const bytes = [];
  for (let size = body.length; ; size = Math.floor(size / 128)) {
    bytes.push(size > 127 ? (size % 128) + 128 : size);
    if (size < 128) break;
  }
  return Uint8Array.from([type, ...bytes, ...body]);
};
const decodeHeader = (data) => {
  let offset = 1;
  while (data[offset++] > 127) {}
  return data.slice(offset);
};

class LocalBroker {
  constructor() { this.sockets = new Set(); this.publishes = []; this.hold = false; }
  forWorker(own) {
    const broker = this;
    return class {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.bufferedAmount = 0;
        broker.sockets.add(this);
        own.add(this);
        queueMicrotask(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen();
        });
      }
      inject(packet) {
        if (this.readyState === 1) this.onmessage({ data: packet.slice().buffer });
      }
      send(data) {
        const type = data[0];
        if (type === 0x10) return queueMicrotask(() => this.inject(wire(0x20, [0, 0])));
        if (type === 0x82) {
          const body = decodeHeader(data);
          const size = body[2] * 256 + body[3];
          this.topic = Buffer.from(body.slice(4, 4 + size)).toString();
          return queueMicrotask(() => this.inject(wire(0x90, [0, 1, 0])));
        }
        if (type === 0xc0) return queueMicrotask(() => this.inject(wire(0xd0, [])));
        if (type !== 0x30) return;
        const body = decodeHeader(data);
        const size = body[0] * 256 + body[1];
        const topic = Buffer.from(body.slice(2, 2 + size)).toString();
        const entry = { socket: this, topic, packet: data.slice(), payload: body.slice(2 + size) };
        broker.publishes.push(entry);
        if (!broker.hold) queueMicrotask(() => broker.deliver(entry));
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        broker.sockets.delete(this);
        own.delete(this);
        queueMicrotask(() => this.onclose?.());
      }
    };
  }
  deliver(entry) {
    for (const socket of this.sockets) {
      if (socket.topic === entry.topic && socket.url === entry.socket.url) socket.inject(entry.packet);
    }
  }
}

function createWorker(broker, session = {}, tab = { id: 1, windowId: 1, url: 'https://cinema.example/title?private=1#clip' }, clock) {
  const hooks = () => {
    const handlers = [];
    return { addListener: (fn) => handlers.push(fn), emit: (...args) => handlers.map((fn) => fn(...args)) };
  };
  const sentToFrames = [];
  const injections = [];
  const frameListeners = new Map();
  const optional = new Set();
  const availableTabs = new Map([[tab.id, tab]]);
  let frames = [{ frameId: 0, parentFrameId: -1, documentId: 'top', documentLifecycle: 'active', url: tab.url }];
  let activeWindow = tab.windowId;
  const runtime = {
    id: 'test-extension',
    getURL: (p) => 'chrome-extension://test-extension/' + p,
    getContexts: async () => [{ contextType: 'SIDE_PANEL', windowId: activeWindow }],
    onConnect: hooks(), onMessage: hooks(),
  };
  const chrome = {
    runtime,
    storage: {
      local: { setAccessLevel: async () => {} },
      session: {
        get: async () => copy(session),
        set: async (entries) => Object.assign(session, copy(entries)),
        remove: async (key) => { delete session[key]; },
      },
    },
    tabs: {
      get: async (id) => { if (!availableTabs.has(id)) throw Error('missing tab'); return copy(availableTabs.get(id)); },
      query: async ({ windowId }) => [...availableTabs.values()].filter((t) => windowId === t.windowId && t.id === tab.id).map((item) => copy(item)),
      sendMessage: async (id, msg, target) => {
        sentToFrames.push({ id, msg, target });
        queueMicrotask(() => frameListeners.get(target.documentId)?.(msg, { id: runtime.id }));
      },
      onRemoved: hooks(),
      update: async (id, data) => Object.assign(availableTabs.get(id), data),
    },
    webNavigation: {
      getAllFrames: async () => copy(frames),
      onCommitted: hooks(), onCompleted: hooks(),
    },
    commands: { onCommand: hooks() },
    sidePanel: { open: async () => {} },
    action: { onClicked: hooks() },
    permissions: {
      onRemoved: hooks(),
      contains: async ({ origins }) => origins.every((origin) => optional.has(origin)),
    },
    scripting: { executeScript: async (opts) => injections.push(copy(opts)) },
  };
  const timers = new Set();
  const own = new Set();
  const ctx = vm.createContext({
    console, chrome, crypto: webcrypto, btoa, atob, URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer,
    Date: class extends Date { static now() { return clock?.now ?? Date.now(); } },
    WebSocket: broker.forWorker(own),
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    clearInterval: (id) => { timers.delete(id); clearInterval(id); },
  });
  ctx.self = ctx;
  const execute = (source) => vm.runInContext(source, ctx);
  ctx.importScripts = (...files) => { for (const file of files) execute(fs.readFileSync('extension/' + file, 'utf8')); };
  execute(fs.readFileSync('extension/background.js', 'utf8'));
  return {
    tab, ctx, execute, session, chrome, sentToFrames, injections, optional, frameListeners,
    setFrames: (next) => { frames = next; },
    frameMessage: (msg, frameId = 0, documentId = 'top') => runtime.onMessage.emit(
      { to: 'top', ...msg }, { id: runtime.id, tab, frameId, documentId, documentLifecycle: 'active' }),
    fakePanel: () => {
      const messages = [];
      const port = {
        name: 'watch-party-panel', sender: { id: runtime.id, url: runtime.getURL('panel.html'), documentId: 'panel' },
        onDisconnect: hooks(), onMessage: hooks(), postMessage: (data) => messages.push(copy(data)),
      };
      runtime.onConnect.emit(port);
      return {
        messages, send: (kind, details) => port.onMessage.emit({ kind, generation: 1, ...details }),
      };
    },
    stop: async () => {
      for (const socket of own) { socket.onclose = null; socket.close(); }
      for (const timer of timers) clearTimeout(timer);
      await sleep(1);
    }
  };
}

function connectVideo(worker, clock) {
  class FakeVideo extends EventTarget {
    paused = true;
    position = 0;
    duration = 120;
    readyState = 4;
    playbackRate = 1;
    seeking = false;
    get currentTime() { return this.position; }
    set currentTime(time) {
      this.position = time;
      queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360 }; }
    play() {
      if (this.paused) {
        this.paused = false;
        queueMicrotask(() => this.dispatchEvent(new Event('play')));
      }
      return Promise.resolve();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      queueMicrotask(() => this.dispatchEvent(new Event('pause')));
    }
  }
  const video = new FakeVideo();
  const intervals = new Map();
  const timeouts = new Set();
  const ctx = vm.createContext({
    window: new EventTarget(), document: { querySelectorAll: () => [video] },
    getComputedStyle: () => ({ visibility: 'visible' }), innerWidth: 640, innerHeight: 360,
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: (fn, ms) => { const timer = { fn, due: clock.now + ms }; timeouts.add(timer); return timer; },
    clearTimeout: (timer) => timeouts.delete(timer), setInterval: (fn, ms) => intervals.set(ms, fn),
    chrome: { runtime: {
      id: worker.chrome.runtime.id,
      onMessage: { addListener: (fn) => worker.frameListeners.set('top', fn) },
      sendMessage: async (msg) => worker.frameMessage(msg),
    } },
  });
  vm.runInContext(fs.readFileSync('extension/video.js', 'utf8'), ctx);
  return {
    video, tick: intervals.get(5000),
    runTimers: () => {
      for (const timer of timeouts) {
        if (clock.now < timer.due) continue;
        timeouts.delete(timer);
        timer.fn();
      }
    },
  };
}

async function withPlayback(run, { lateGuest = false, guestBehind = 0 } = {}) {
  const clock = { now: Date.now() };
  const guestClock = { get now() { return clock.now - guestBehind; } };
  const broker = new LocalBroker();
  const host = createWorker(broker, {}, undefined, clock);
  const guest = createWorker(broker, {}, undefined, guestClock);
  const workers = [host, guest];
  const drain = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise(setImmediate);
      const queues = workers.map((worker) => worker.execute('rooms.get(1).queue'));
      await Promise.all(queues);
      await new Promise(setImmediate);
      if (workers.every((worker, i) => worker.execute('rooms.get(1).queue') === queues[i])) return;
    }
    assert.fail('worker queues did not drain');
  };
  const send = async (emit) => {
    const before = broker.publishes.length;
    emit();
    await drain();
    return broker.publishes.slice(before);
  };
  const deliver = async (...entries) => {
    const before = broker.publishes.length;
    entries.forEach((entry) => { assert(entry, 'expected a packet from the chosen broker'); broker.deliver(entry); });
    await drain();
    return broker.publishes.length - before;
  };
  try {
    await Promise.all([host.execute('startup'), guest.execute('startup')]);
    const hosted = await host.execute("startRoom(1, {role:'host',name:'Host'})");
    assert(hosted.ok);
    guest.ctx.invite = hosted.code;
    assert((await guest.execute("startRoom(1, {role:'guest',name:'Guest',code:invite})")).ok);
    await drain();
    assert.equal(host.execute('memberCount(rooms.get(1))'), 2);
    assert.equal(guest.execute('memberCount(rooms.get(1))'), 2);
    await Promise.all([host.execute('activatePlayer(1)'), guest.execute('activatePlayer(1)')]);
    const A = connectVideo(host, clock);
    const B = lateGuest ? null : connectVideo(guest, guestClock);
    await drain();
    broker.hold = true;
    await run({ A, B, host, guest, clock, send, deliver, drain });
  } finally {
    await host.stop();
    await guest.stop();
  }
}

const playbackChecks = [
  ['#1: a newer host tick overtakes the first play', () => withPlayback(async ({ A, B, guest, clock, send, deliver }) => {
    const play = await send(() => A.video.play());
    clock.now += 1000;
    A.video.position = 1;
    const tick = await send(A.tick);
    await deliver(tick[1]);
    assert.equal(B.video.paused, true, 'one drift sample does not start playback');
    assert.equal(await deliver(play[0], play[1], play[2]), 0, 'remote play does not echo');
    assert.equal(B.video.paused, false, 'the explicit first play starts B before the next tick');
    assert.equal(guest.execute("rooms.get(1).control.history.filter(({text}) => text === 'Host · oynatdı · 0:00').length"), 1);
  })],
  ['#5: B’s delayed pause reaches A after A resumes at 63.81', () => withPlayback(async ({ A, B, guest, clock, send, deliver }) => {
    const initialPlay = await send(() => A.video.play());
    await deliver(initialPlay[0]);
    clock.now += 4000;
    A.video.position = B.video.position = 63.81;
    const buffering = await send(() => guest.frameMessage({ kind: 'videoEvent', action: 'buffering', time: 63.81 }));
    await deliver(buffering[0]);
    assert.equal(A.video.paused, true, 'A is paused before resuming');
    clock.now += 100;
    const pause = await send(() => B.video.pause());
    clock.now += 3000;
    const replay = await send(() => A.video.play());
    assert.equal(A.video.paused, false);
    await deliver(pause[2]);
    clock.now += 3000;
    const tick = await send(A.tick);
    await deliver(tick[1], replay[0]);
    assert.deepEqual([A.video.paused, B.video.paused], [false, false], 'the old pause must not undo A’s resume');
  })],
  ['play and position reach the room before B discovers its video', () => withPlayback(async ({ A, host, guest, clock, send, deliver, drain }) => {
    const play = await send(() => A.video.play());
    await deliver(play[0]);
    clock.now += 1000;
    const seek = await send(() => host.execute("sendCommand(rooms.get(1), { t: 'video', action: 'seek', time: 60 })"));
    await deliver(seek[1]);
    const B = connectVideo(guest, clock);
    await drain();
    assert.equal(B.video.currentTime, 60, 'the last position and play state are both applied');
    assert.equal(B.video.paused, false, 'discovery applies the pending play');
  }, { lateGuest: true })],
  ['B can pause and play immediately after a remote play', () => withPlayback(async ({ A, B, clock, send, deliver }) => {
    const initialPlay = await send(() => A.video.play());
    await deliver(initialPlay[0]);
    clock.now += 100;
    const pause = await send(() => B.video.pause());
    assert.equal(pause.length, 3, 'user pause must be sent during the drift cooldown');
    await deliver(pause[0]);
    assert.equal(A.video.paused, true);
    clock.now += 100;
    const play = await send(() => B.video.play());
    await deliver(play[0]);
    assert.equal(A.video.paused, false);
  })],
  ['old ticks and a delayed buffering report cannot undo a new guest play', () => withPlayback(async ({ A, B, host, clock, send, deliver }) => {
    const tick1 = await send(A.tick);
    clock.now += 5000;
    const tick2 = await send(A.tick);
    const buffer = await send(() => host.frameMessage({ kind: 'videoEvent', action: 'buffering', time: 0 }));
    clock.now += 1000;
    const play = await send(() => B.video.play());
    await deliver(play[0]);
    clock.now += 3000;
    await deliver(tick1[0], tick2[1], buffer[2]);
    assert.deepEqual([A.video.paused, B.video.paused], [false, false]);
  })],
  ['two current host ticks recover a play dropped on all brokers', () => withPlayback(async ({ A, B, clock, send, deliver }) => {
    const play = await send(() => A.video.play());
    assert.equal(play.length, 3);
    clock.now += 1000;
    A.video.position = 1;
    const first = await send(A.tick);
    await deliver(first[0]);
    assert.equal(B.video.paused, true);
    clock.now += 5000;
    A.video.position = 6;
    const second = await send(A.tick);
    assert.equal(await deliver(second[1]), 0, 'drift correction does not echo');
    assert.equal(B.video.paused, false);
    assert(B.video.currentTime >= 6);
  })],
  ['a guest with a slower clock can respond to the last host command', () => withPlayback(async ({ A, B, clock, send, deliver }) => {
    const initialPlay = await send(() => A.video.play());
    await deliver(initialPlay[0]);
    clock.now += 100;
    const pause = await send(() => B.video.pause());
    await deliver(pause[1]);
    assert.equal(A.video.paused, true);
  }, { guestBehind: 5000 })],
  ['the remote seek is quiet, but a quick local seek is sent', () => withPlayback(async ({ A, B, clock, send, deliver }) => {
    await send(() => { A.video.currentTime = 10; });
    clock.now += 350;
    const seek = await send(A.runTimers);
    await deliver(seek[0]);
    assert.equal(B.video.currentTime, 10);
    clock.now += 350;
    assert.equal((await send(B.runTimers)).length, 0, 'the applied seek was not resubmitted');
    await send(() => { B.video.currentTime = 60; });
    clock.now += 350;
    const response = await send(B.runTimers);
    await deliver(response[2]);
    assert.equal(A.video.currentTime, 60);
  })],
  ['a local pause during buffering and seeking cancels the wait before ready arrives', () => withPlayback(async ({ A, B, clock, send, deliver }) => {
    const play = await send(() => A.video.play());
    await deliver(play[0]);
    B.video.readyState = 2;
    B.video.dispatchEvent(new Event('waiting'));
    clock.now += 1500;
    const buffer = await send(B.runTimers);
    await deliver(buffer[0]);
    assert.equal(A.video.paused, true);
    clock.now += 100;
    B.video.seeking = true;
    const pauseAndReady = await send(() => B.video.pause());
    assert.equal(pauseAndReady.length, 6);
    await deliver(pauseAndReady[0], pauseAndReady[3]);
    assert.deepEqual([A.video.paused, B.video.paused], [true, true]);
  })],
];

async function checkPlayback() {
  const failures = [];
  for (const [name, run] of playbackChecks) {
    try { await run(); console.log(`PASS: ${name}`); }
    catch (error) { failures.push(error); console.error(`FAIL: ${name}\n${error.stack}`); }
  }
  assert.equal(failures.length, 0, 'playback regressions');
}

async function checkV4() {
  const broker = new LocalBroker();
  const host = createWorker(broker);
  let guest = createWorker(broker);
  try {
    await host.execute('startup');
    await guest.execute('startup');
    const hosted = await host.execute("startRoom(1, {role:'host',name:'Host'})");
    assert(hosted.ok);
    host.ctx.invite = guest.ctx.invite = hosted.code;
    assert.equal(hosted.code.length, 168);
    assert.equal(host.execute('parseInvite(invite).roomId.length'), 16);
    assert.equal(host.execute('parseInvite(invite).inviteSecret.length'), 32);
    assert.equal(host.execute("parseInvite('OLD123')"), null);
    assert(host.execute("parseInvite(invite.split('.').map((part, i) => i === 3 ? '1000000000' : part).join('.'))") === null);
    const joined = await guest.execute("startRoom(1, {role:'guest',name:'Guest',code:invite})");
    assert(joined.ok);
    await sleep(120);
    assert.equal(host.execute('memberCount(rooms.get(1))'), 2);
    assert.equal(guest.execute('memberCount(rooms.get(1))'), 2);

    const hp = host.fakePanel();
    hp.send('bind', { windowId: 1, tabId: 1 });
    await sleep();
    const bound = hp.messages.find((m) => m.kind === 'snapshot');
    assert.equal(bound.origin, 'https://cinema.example');
    assert.equal(bound.room.code, hosted.code);

    await host.execute('activatePlayer(1)');
    host.frameMessage({ kind: 'playerDiscovery', area: 100000 }, 0, 'stale-top');
    assert.equal(host.execute('playerAvailable(1)'), false);
    host.frameMessage({ kind: 'playerDiscovery', area: 100000 });
    assert.equal(host.execute('playerAvailable(1)'), true);
    host.setFrames([
      { frameId: 0, parentFrameId: -1, documentId: 'top', documentLifecycle: 'active', url: host.tab.url },
      { frameId: 2, parentFrameId: 0, documentId: 'frame', documentLifecycle: 'active', url: 'https://video.example/p' },
    ]);
    await host.execute('refreshPlayers(1)');
    assert.equal(host.injections.length, 1);
    host.optional.add('https://video.example/*');
    assert.equal(await host.execute("approveFrame(1, 'https://video.example')"), true);
    host.frameMessage({ kind: 'playerDiscovery', area: 200000 }, 2, 'frame');
    assert.equal(host.execute('selectedPlayer(1).documentId'), 'frame');

    await guest.execute('activatePlayer(1)');
    guest.frameMessage({ kind: 'playerDiscovery', area: 180000 });
    host.sentToFrames.length = 0;
    guest.sentToFrames.length = 0;
    host.frameMessage({ kind: 'videoEvent', action: 'play', time: 18 }, 0, 'top');
    await sleep(80);
    assert.equal(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply'), false);
    const playIndex = broker.publishes.length;
    host.frameMessage({ kind: 'videoEvent', action: 'play', time: 18 }, 2, 'frame');
    await sleep(100);
    assert.equal(guest.sentToFrames.filter(({ msg }) => msg.kind === 'apply' && msg.action === 'play').length, 1);
    host.frameMessage({ kind: 'videoEvent', action: 'pause', time: 20 }, 2, 'frame');
    await sleep(60);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'pause' && msg.time === 20));
    host.frameMessage({ kind: 'videoEvent', action: 'seek', time: 23, paused: true }, 2, 'frame');
    await sleep(60);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'seek' && msg.time === 23));

    const before = broker.publishes.length;
    hp.send('chat', { id: 1, text: 'Movie 0:33' });
    await sleep(100);
    const chat = broker.publishes[before];
    assert(chat);
    assert.equal(Buffer.from(chat.payload).includes(Buffer.from('Movie 0:33')), false);
    assert.equal(Buffer.from(chat.payload).includes(Buffer.from(hosted.code)), false);
    assert.equal(chat.topic.includes(hosted.code.split('.')[2]), false);
    assert.equal(guest.execute("rooms.get(1).control.history.filter(x => x.text === 'Movie 0:33').length"), 1);
    broker.deliver(chat);
    await sleep(80);
    assert.equal(guest.execute("rooms.get(1).control.history.filter(x => x.text === 'Movie 0:33').length"), 1);

    hp.send('share', { id: 2, origin: 'https://cinema.example' });
    await sleep(120);
    assert.equal(guest.execute('rooms.get(1).control.destination'), 'https://cinema.example');
    assert.equal(guest.execute("safeDestination('https://cinema.example/path?private=1')"), null);
    assert.equal(guest.execute("safeDestination('http://cinema.example')"), null);
    assert.equal(guest.execute("shareableOrigin('https://cinema.example/title?private=1#clip')"), 'https://cinema.example');
    const guestCount = broker.publishes.length;
    await guest.execute("send(rooms.get(1),{ t:'where', url:'https://cinema.example' })");
    assert.equal(broker.publishes.length, guestCount);

    host.sentToFrames.length = 0;
    guest.sentToFrames.length = 0;
    hp.send('countdown', { id: 3 });
    await sleep();
    assert(host.sentToFrames.some(({ msg, target }) => msg.kind === 'cdPrep' && target.documentId === 'frame'));
    host.frameMessage({ kind: 'videoEvent', action: 'cdTime', time: 24 }, 2, 'frame');
    await sleep(150);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'effect' && msg.effect === 'countdown'));
    await sleep(3000);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'play' && msg.time === 24));

    hp.send('reaction', { id: 4, emoji: '🔥' });
    await sleep(100);
    const reaction = guest.sentToFrames.find(({ msg }) => msg.kind === 'effect' && msg.effect === 'reaction');
    assert(reaction && reaction.msg.emoji === '🔥' && !('name' in reaction.msg));
    guest.sentToFrames.length = 0;
    host.frameMessage({ kind: 'videoEvent', action: 'buffering', time: 25 }, 2, 'frame');
    await sleep(60);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'pause'));
    host.frameMessage({ kind: 'videoEvent', action: 'ready', time: 25 }, 2, 'frame');
    await sleep(60);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'play' && msg.time === 25));

    hp.send('jump', { id: 5, time: 33 });
    await sleep(80);
    assert(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply' && msg.action === 'seek' && msg.time === 33));

    const oldId = guest.execute('rooms.get(1).myId');
    const oldSeq = guest.execute('rooms.get(1).seq');
    const oldSession = guest.session;
    await guest.stop();
    guest = createWorker(broker, oldSession);
    await guest.execute('startup');
    await sleep(80);
    assert.equal(guest.execute('rooms.get(1).myId'), oldId);
    assert(guest.execute('rooms.get(1).seq') > oldSeq);
    assert.equal(guest.execute('rooms.get(1).control.destination'), 'https://cinema.example');
    guest.frameMessage({ kind: 'playerDiscovery', area: 180000 });
    guest.sentToFrames.length = 0;
    const playPacket = broker.publishes[playIndex];
    assert(playPacket);
    broker.deliver(playPacket);
    const count = guest.execute("rooms.get(1).control.history.filter(x => x.text === 'Movie 0:33').length");
    broker.deliver(chat);
    await sleep(60);
    assert.equal(guest.execute("rooms.get(1).control.history.filter(x => x.text === 'Movie 0:33').length"), count);

    assert.equal(guest.sentToFrames.some(({ msg }) => msg.kind === 'apply'), false);
    assert.equal(host.execute("advanceReplay(advanceReplay(null, 12), 10).bits"), '5');
    assert.equal(host.execute("advanceReplay(advanceReplay(advanceReplay(null, 12), 10), 10)"), null);
    assert.equal(host.execute("advanceReplay(advanceReplay(null, 100), 1)"), null);
    assert.equal(host.execute("validData({t:'tick',time:Infinity,dur:0,paused:false})"), false);
    assert.equal(host.execute("validData({t:'react',e:'arbitrary'})"), false);
    assert.equal(host.execute("validVideoEvent({to:'top',kind:'videoEvent',action:'seek',time:1,paused:'true'})"), false);
    assert.equal(host.execute("new MqttLite('', '', '')._parse(new Uint8Array(0).buffer, () => {})"), undefined);
    assert.throws(() => host.execute("new MqttLite('', '', '')._parse(new ArrayBuffer(65537), () => {})"), /buffer limit/);
    assert.throws(() => host.execute("new MqttLite('', '', '')._parse(Uint8Array.from([0x30,128,128,128,128]).buffer, () => {})"), /four bytes/);
    assert.throws(() => host.execute("new MqttLite('', '', '')._parse(Uint8Array.from([0x30,129,72]).buffer, () => {})"), /packet limit/);
    assert.equal(await host.execute("seal(rooms.get(1), {test:1}).then(data => open({...rooms.get(1), aad: te.encode('v4|other')},data))"), null);
    hp.send('leave', { id: 6 });
    await sleep(120);
    const left = hp.messages.find((m) => m.kind === 'result' && m.id === 6);
    assert(left.result.stats.watched >= 0 && left.result.stats.msgs >= 1 && left.result.stats.waits >= 1);
    console.log('PASS: countdown, reactions, buffering, timestamp seek, summary, packet bounds, AAD');
    console.log('PASS: v4 invites, recipient identity, three-broker dedup, ordered replay window, HTTPS sharing, player permissions, selected frame, controls, worker restore');
  } finally {
    await host.stop();
    await guest.stop();
  }
}

(async () => {
  if (!process.argv.includes('--sync')) await checkV4();
  await checkPlayback();
})().catch((error) => { console.error(error); process.exitCode = 1; });




