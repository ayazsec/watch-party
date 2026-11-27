(() => {
  const $ = (id) => document.getElementById(id);
  const reacts = [['😂', 'Gülüş'], ['😱', 'Qorxu'], ['❤️', 'Ürək'], ['🔥', 'Alov'], ['👏', 'Alqış'], ['😢', 'Kədər']];
  const reasons = ['1 dəqiqə', 'Qəlyanaltı gətirirəm', 'Zəng gəldi', 'Danışaq'];
  const typing = new Map();
  const requests = new Map();
  let windowId, port, generation = 0, requestId = 0;
  let tabId, room, origin, hasVideo, busy, chipsTimer;
  let effectsTimer;

  function status(text) { $('status').textContent = text; }

  function command(kind, details = {}) {
    if (!port || !Number.isInteger(tabId)) return Promise.resolve({ error: 'Panel aktiv taba bağlanmayıb.' });
    const id = ++requestId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(id, { error: 'Cavab gəlmədi. Yenidən cəhd et.' }), 15000);
      requests.set(id, { resolve, timer });
      port.postMessage({ kind, id, generation, ...details });
    });
  }

  function finish(id, result) {
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    clearTimeout(request.timer);
    request.resolve(result);
  }

  function rejectRequests() {
    for (const id of requests.keys()) finish(id, {});
  }

  function makeButton(text, click) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', click);
    return button;
  }

  function renderLine(item) {
    const node = document.createElement('div');
    node.className = item.type === 'chat' ? 'chat-line' + (item.me ? ' me' : '') : 'system';
    if (item.type === 'chat') {
      const name = document.createElement('span');
      name.className = 'sender';
      name.textContent = item.me ? 'Sən' : item.name;
      node.append(name);
      let start = 0;
      const times = /\b(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\b/g;
      for (const match of item.text.matchAll(times)) {
        const time = Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        const button = makeButton(match[0], () => act('jump', { time }));
        button.className = 'time-link';
        button.title = 'Hər iki pleyeri bu vaxta keçir';
        node.append(document.createTextNode(item.text.slice(start, match.index)), button);
        start = match.index + match[0].length;
      }
      node.append(document.createTextNode(item.text.slice(start)));
    } else node.textContent = item.text;
    if (item.type === 'chat') {
      const stamp = document.createElement('time');
      stamp.className = 'stamp';
      const date = new Date(item.at);
      stamp.dateTime = date.toISOString();
      stamp.textContent = date.toLocaleTimeString('az-AZ', { hour: '2-digit', minute: '2-digit' });
      node.append(stamp);
    }
    return node;
  }

  function appendLine(item) {
    const feed = $('messages');
    const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
    feed.append(renderLine(item));
    if (feed.childElementCount > 120) feed.firstElementChild.remove();
    if (bottom) feed.scrollTop = feed.scrollHeight;
  }

  function renderPlayer() {
    $('video-status').textContent = hasVideo ? 'Video tapıldı' : 'Video axtarılır. Pleyeri aç və ya əlavənin ikonuna bas.';
    $('countdown').disabled = !hasVideo;
  }

  function renderDestination() {
    const url = room?.destination;
    $('destination').hidden = !url || url === origin;
    $('destination-url').textContent = url || '';
  }

  function renderMembers() {
    $('members').hidden = !room;
    $('members').textContent = room ? room.n + ' nəfər' : '';
  }

  function renderIframeOrigins(origins) {
    $('iframe-settings').hidden = !origins?.length;
    $('iframe-origins').replaceChildren(...(origins || []).map((origin) => makeButton(origin, async () => {
      const current = generation;
      const url = new URL(origin);
      try {
        const allowed = await chrome.permissions.request({ origins: [url.protocol + '//' + url.hostname + '/*'] });
        if (current !== generation) return;
        if (allowed) await act('iframe', { origin });
        else status('Pleyer üçün icazə verilmədi.');
      } catch { if (current === generation) status('Pleyer icazəsi alınmadı.'); }
    })));
  }

  function renderSnapshot(data) {
    room = data.room;
    origin = data.origin;
    hasVideo = data.hasVideo;
    $('lobby').hidden = !!room;
    $('room').hidden = !room;
    $('share').hidden = room?.role !== 'host' || !origin;
    $('share-origin').textContent = origin || '';
    $('copy-fallback').hidden = true;
    $('copy-fallback').value = '';
    if (room) {
      $('invite').value = '';
      $('card').hidden = true;
    }
    renderMembers();
    renderPlayer();
    if (data.iframeOrigins) renderIframeOrigins(data.iframeOrigins);
    renderDestination();
    const feed = $('messages');
    feed.replaceChildren(...(room?.history || []).map(renderLine));
    feed.scrollTop = feed.scrollHeight;
    status(room && !room.online ? 'Broker bağlantısı bərpa olunur…' : '');
  }

  function showStats(stats) {
    if (!stats) return;
    const card = $('card');
    const title = document.createElement('h2');
    title.textContent = 'Film gecəsi bitdi';
    const grid = document.createElement('dl');
    const mins = (ms) => Math.round(ms / 60000) + ' dəq';
    const top = Object.entries(stats.reacts).sort((a, b) => b[1] - a[1])[0];
    for (const [label, value] of [
      ['Otaqda birlikdə', mins(stats.end - stats.start)], ['Film oynadı', mins(stats.watched * 1000)],
      ['Mesajlar', stats.msgs], ['Ən çox reaksiya', top ? top[0] + ' × ' + top[1] : '—'],
      ['Yükləmə gözləməsi', stats.waits],
    ]) {
      const term = document.createElement('dt');
      const data = document.createElement('dd');
      term.textContent = label;
      data.textContent = value;
      grid.append(term, data);
    }
    card.replaceChildren(title, grid, makeButton('Bağla', () => { card.hidden = true; }));
    card.hidden = false;
  }

  function effects(word, duration) {
    const node = document.createElement('span');
    node.className = 'effect';
    node.textContent = word;
    $('effects').append(node);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) node.animate([{ opacity: 0, transform: 'scale(1.25)' }, { opacity: 1, offset: .15 }, { opacity: 0 }], duration);
    setTimeout(() => node.remove(), duration);
  }

  function countdown() {
    clearInterval(effectsTimer);
    const steps = ['3', '2', '1', '▶'];
    effects(steps.shift(), 900);
    effectsTimer = setInterval(() => {
      effects(steps.shift(), 900);
      if (!steps.length) clearInterval(effectsTimer);
    }, 1000);
  }

  function focusTarget(target) {
    if (!room) { $('name').focus(); return; }
    if (target === 'reactions') $('reactions').querySelector('button').focus();
    else $('chat-input').focus();
  }

  function renderEvent(e) {
    if (e.type === 'iframe-options') { renderIframeOrigins(e.origins); return; }
    if (e.type === 'video') { hasVideo = e.hasVideo; renderPlayer(); return; }
    if (e.type === 'focus') { focusTarget(e.target); return; }
    if (!room) return;
    switch (e.type) {
      case 'line':
        if (e.item.type === 'chat') typing.delete(e.item.name);
        appendLine(e.item);
        break;
      case 'members': room.n = e.n; renderMembers(); break;
      case 'destination': room.destination = e.url; renderDestination(); break;
      case 'typing': typing.set(e.name, Date.now() + 4000); break;
      case 'reaction': effects(e.emoji, 1400); break;
      case 'countdown': countdown(); break;
      case 'chips':
        clearTimeout(chipsTimer);
        $('chips').hidden = !e.on;
        if (e.on) chipsTimer = setTimeout(() => { $('chips').hidden = true; }, 20000);
        break;
      case 'connection': status(e.text); break;
      case 'expired':
        renderSnapshot({ room: null, origin, hasVideo });
        status('Otağın müddəti bitdi. Yeni dəvət üçün yeni otaq yarat.');
        break;
    }
  }

  async function bind() {
    if (!port || !Number.isInteger(windowId)) return;
    const target = port;
    const next = ++generation;
    tabId = null;
    rejectRequests();
    room = null;
    typing.clear();
    clearInterval(effectsTimer);
    $('effects').replaceChildren();
    $('lobby').hidden = true;
    $('room').hidden = true;
    $('members').hidden = true;
    $('iframe-settings').open = false;
    renderIframeOrigins([]);
    $('card').hidden = true;
    $('invite').value = '';
    $('chat-input').value = '';
    $('chips').hidden = true;
    $('typing').textContent = '';
    $('messages').replaceChildren();
    $('copy-fallback').value = '';
    busy = false;
    $('create').disabled = false;
    $('join').disabled = false;
    status('Aktiv tab yoxlanılır…');
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (generation !== next || port !== target || !tab) return;
    tabId = tab.id;
    target.postMessage({ kind: 'bind', tabId, windowId, generation: next });
  }

  function connect() {
    const connection = chrome.runtime.connect({ name: 'watch-party-panel' });
    port = connection;
    connection.onMessage.addListener((data) => {
      if (connection !== port || data.generation !== generation) return;
      if (data.kind === 'snapshot') renderSnapshot(data);
      if (data.kind === 'event') renderEvent(data.event);
      if (data.kind === 'result') finish(data.id, data.result);
    });
    connection.onDisconnect.addListener(() => {
      if (connection !== port) return;
      port = null;
      rejectRequests();
      status('Panel yenidən bağlanır…');
      setTimeout(connect, 350);
    });
    void bind();
  }

  async function act(kind, details) {
    const current = generation;
    const result = await command(kind, details);
    if (generation === current && result.error) status(result.error);
    return result;
  }

  async function enter(kind) {
    if (busy) return;
    const name = $('name').value.trim();
    const code = $('invite').value.trim();
    if (!name) { status('Adını yaz.'); $('name').focus(); return; }
    if (kind === 'join' && !code.startsWith('v4.')) { status('V4 dəvətini yapışdır.'); $('invite').focus(); return; }
    const current = generation;
    busy = true;
    $('create').disabled = true;
    $('join').disabled = true;
    status(kind === 'create' ? 'Otaq yaradılır…' : 'Otağa qoşulur…');
    void chrome.storage.local.set({ bizName: name }).catch(() => {});
    const result = await act(kind, { name, code });
    if (generation !== current) return;
    $('create').disabled = false;
    $('join').disabled = false;
    busy = false;
    if (!result.error && room) $('chat-input').focus();
  }

  $('create').addEventListener('click', () => enter('create'));
  $('room-form').addEventListener('submit', (e) => { e.preventDefault(); void enter('join'); });
  $('copy').addEventListener('click', async () => {
    const code = room?.code;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      if (room?.code === code) status('Dəvət kopyalandı.');
    } catch {
      if (room?.code !== code) return;
      $('copy-fallback').value = code;
      $('copy-fallback').hidden = false;
      $('copy-fallback').select();
      status('Dəvəti seçilmiş sahədən kopyala.');
    }
  });
  $('share-button').addEventListener('click', () => act('share', { origin }));
  $('go').addEventListener('click', () => act('go', { url: room?.destination }));
  $('countdown').addEventListener('click', () => act('countdown'));
  $('leave').addEventListener('click', async () => {
    const current = generation;
    const result = await act('leave');
    if (generation === current) showStats(result.stats);
  });
  $('chat').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('chat-input').value.trim();
    if (!text) return;
    const current = generation;
    $('chat-input').value = '';
    const result = await act('chat', { text });
    if (result.error && generation === current && !$('chat-input').value) $('chat-input').value = text;
    $('chips').hidden = true;
  });
  $('chat-input').addEventListener('input', () => {
    if ($('chat-input').value.trim()) void command('typing');
  });
  for (const [emoji, label] of reacts) {
    const button = makeButton(emoji, () => act('reaction', { emoji }));
    button.setAttribute('aria-label', label);
    $('reactions').append(button);
  }
  for (const text of reasons) {
    $('chips').append(makeButton(text, () => { void act('chat', { text }); $('chips').hidden = true; }));
  }
  setInterval(() => {
    for (const [name, until] of typing) if (Date.now() >= until) typing.delete(name);
    const names = [...typing.keys()];
    const text = names.length ? names.join(', ') + ' yazır…' : '';
    if ($('typing').textContent !== text) $('typing').textContent = text;
  }, 350);
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || !['KeyC', 'KeyR'].includes(e.code)) return;
    e.preventDefault();
    focusTarget(e.code === 'KeyR' ? 'reactions' : 'chat');
  });
  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === windowId) void bind(); });
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (id === tabId && (change.url || change.status === 'complete')) void command('snapshot');
  });
  void chrome.storage.local.get('bizName').then(({ bizName }) => { if (typeof bizName === 'string') $('name').value ||= bizName; });
  void chrome.windows.getCurrent().then((window) => { windowId = window.id; connect(); });
})();
