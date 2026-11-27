// Yalnız üst səhifədə işləyir: chat paneli, tam ekran rejimi, reaksiyalar, geri sayım, bildirişlər,
// video hadisələrinin ötürülməsi. Bağlantının özü background.js-dədir (MQTT relay, şifrəli).
(() => {
  if (window.__bizPartyLoaded) return;
  window.__bizPartyLoaded = true;

  const S = {
    role: null, code: null, name: '', myId: null, memberCount: 0,
    inRoom: false, busy: false, open: false, unread: 0, hasVideo: false,
    w: 340,                    // panelin eni (dartıb dəyişmək olur)
    duration: 0,               // videonun uzunluğu (vaxt linkləri üçün)
    oneWay: 0.4,               // mesajın yolda keçirdiyi təxmini vaxt (san.)
    rtts: [], latSent: {},
    waitingFor: new Map(),     // yüklənən dostlar: from -> ad
    pausedForWait: false,
    hostUrl: null, promptedUrl: null, seenOther: {},
    typing: new Map(),         // ad -> son siqnal vaxtı
    lastTypingSent: 0,
    cdPending: false, reactTimes: [], lastTick: 0,
  };

  const REACTS = ['😂', '😱', '❤️', '🔥', '👏', '😢'];
  const REASONS = ['🚻 1 dəqiqə', '🍿 Qəlyanaltı gətirirəm', '📞 Zəng gəldi', '💬 Danışaq'];

  // ---------- UI ----------
  const host = document.createElement('div');
  host.id = 'birlikde-izle-root';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .fab { position: fixed; right: 18px; bottom: 90px; z-index: 2147483647; width: 52px; height: 52px;
      border-radius: 50%; border: none; cursor: pointer; background: #e50914; color: #fff; font-size: 24px;
      box-shadow: 0 6px 20px rgba(0,0,0,.45); display: grid; place-items: center; transition: transform .15s; }
    .fab:hover { transform: scale(1.07); }
    .badge { position: absolute; top: -4px; right: -4px; min-width: 20px; height: 20px; padding: 0 5px;
      border-radius: 10px; background: #fff; color: #e50914; font: 700 12px/20px system-ui; text-align: center; }
    .panel { position: fixed; top: 0; right: 0; z-index: 2147483647; width: 340px; max-width: 92vw; height: 100vh;
      background: #141414; color: #eee; display: flex; flex-direction: column; border-left: 1px solid #2a2a2a;
      box-shadow: -8px 0 30px rgba(0,0,0,.5); font-size: 14px; }
    .grip { position: absolute; left: -4px; top: 0; bottom: 0; width: 8px; cursor: ew-resize; z-index: 2; }
    .grip:hover, .grip.on { background: linear-gradient(90deg, transparent 3px, #e50914 3px, #e50914 5px, transparent 5px); }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px;
      border-bottom: 1px solid #2a2a2a; }
    header b { font-size: 16px; } header b span { color: #e50914; }
    .x { background: none; border: none; color: #aaa; font-size: 22px; cursor: pointer; line-height: 1; }
    .x:hover { color: #fff; }
    .lobby { padding: 18px 16px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; }
    label { font-size: 12px; color: #999; }
    input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #333; background: #1f1f1f;
      color: #fff; font-size: 14px; outline: none; }
    input:focus { border-color: #e50914; }
    button.btn { padding: 10px 12px; border-radius: 8px; border: none; cursor: pointer; font-weight: 600;
      font-size: 14px; background: #e50914; color: #fff; }
    button.btn:hover { background: #f6121d; }
    button.ghost { background: #2a2a2a; color: #ddd; } button.ghost:hover { background: #333; }
    .or { text-align: center; color: #666; font-size: 12px; margin: 4px 0; }
    .row { display: flex; gap: 8px; }
    .codeIn { text-transform: uppercase; letter-spacing: 3px; font-weight: 700; }
    .status { font-size: 12px; color: #f5a623; min-height: 16px; }
    .hint { font-size: 12px; color: #777; line-height: 1.5; }
    .room { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .roominfo { padding: 12px 16px; border-bottom: 1px solid #2a2a2a; display: flex; flex-direction: column; gap: 8px; }
    .code { display: flex; align-items: center; gap: 8px; }
    .code b { font-size: 22px; letter-spacing: 4px; color: #fff; }
    .small { padding: 6px 10px; font-size: 12px; }
    .meta { font-size: 12px; color: #999; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .meta span { flex: 1; }
    .place { background: #2b2210; border: 1px solid #6b5420; color: #f5d68a; border-radius: 8px; padding: 8px 10px;
      font-size: 12px; display: flex; align-items: center; gap: 8px; }
    .place span { flex: 1; line-height: 1.4; }
    .msgs { flex: 1; overflow-y: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; }
    .m { max-width: 85%; padding: 7px 11px 6px; border-radius: 12px; background: #262626; word-wrap: break-word;
      white-space: pre-wrap; line-height: 1.4; align-self: flex-start; }
    .m.me { align-self: flex-end; background: #e50914; color: #fff; }
    .m .n { display: block; font-size: 11px; color: #e87c82; margin-bottom: 2px; font-weight: 600; }
    .m.me .n { display: none; }
    .m .tm { display: block; text-align: right; font-size: 10px; opacity: .55; margin-top: 2px; }
    .tl { color: #7fc8ff; text-decoration: underline; cursor: pointer; }
    .m.me .tl { color: #fff; font-weight: 700; }
    .sys { align-self: center; font-size: 12px; color: #888; text-align: center; }
    .sys .tm { opacity: .7; }
    .typing { min-height: 18px; padding: 0 16px; font-size: 12px; color: #8a8a8a; font-style: italic; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 16px 6px; }
    .chip { background: #262626; border: 1px solid #3a3a3a; color: #ddd; border-radius: 14px; padding: 5px 10px;
      font-size: 12px; cursor: pointer; }
    .chip:hover { border-color: #e50914; }
    .rbar { display: flex; justify-content: space-between; padding: 4px 14px; border-top: 1px solid #2a2a2a; }
    .rb { background: none; border: none; font-size: 21px; cursor: pointer; padding: 3px 5px; border-radius: 8px;
      transition: transform .1s; }
    .rb:hover { background: #262626; transform: scale(1.18); }
    form { display: flex; gap: 8px; padding: 8px 16px 6px; }
    .keys { font-size: 10.5px; color: #5d5d5d; text-align: center; padding: 0 12px 8px; }
    .card { background: linear-gradient(160deg, #2a0a0c, #141414 70%); border: 1px solid #4a1a1d; border-radius: 12px;
      padding: 16px; display: flex; flex-direction: column; gap: 10px; }
    .card h3 { margin: 0; font-size: 16px; color: #fff; }
    .stat { display: flex; justify-content: space-between; font-size: 13px; color: #ccc; }
    .stat b { color: #fff; }
    /* Videonun üstündəki effektlər */
    .fx { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; overflow: hidden; }
    .fly { position: absolute; bottom: 12%; font-size: 46px; animation: fly 2.6s ease-out forwards;
      filter: drop-shadow(0 4px 10px rgba(0,0,0,.5)); }
    .fly small { display: block; font-size: 11px; color: #fff; text-align: center; font-weight: 600;
      text-shadow: 0 1px 3px #000; }
    @keyframes fly { 0% { transform: translateY(0) scale(.6); opacity: 0; } 12% { opacity: 1; transform: translateY(-20px) scale(1.15); }
      100% { transform: translateY(-55vh) scale(1); opacity: 0; } }
    .cd { position: absolute; inset: 0; display: grid; place-items: center;
      background: radial-gradient(circle, rgba(0,0,0,.55), rgba(0,0,0,.15) 60%, transparent); }
    .cd b { font-size: 180px; color: #fff; font-weight: 800; text-shadow: 0 0 40px #e50914, 0 6px 20px #000;
      animation: pop .95s ease-out forwards; }
    .cd small { position: absolute; top: 62%; color: #fff; font-size: 18px; text-shadow: 0 2px 8px #000; }
    @keyframes pop { 0% { transform: scale(2.2); opacity: 0; } 25% { transform: scale(1); opacity: 1; }
      80% { opacity: 1; } 100% { transform: scale(.7); opacity: 0; } }
    .toasts { position: fixed; right: 18px; bottom: 154px; z-index: 2147483647; display: flex; flex-direction: column;
      gap: 8px; align-items: flex-end; pointer-events: none; max-width: min(360px, 80vw); }
    .toast { background: rgba(20,20,20,.82); color: #fff; padding: 9px 13px; border-radius: 12px; font-size: 14px;
      border-left: 3px solid #e50914; box-shadow: 0 6px 18px rgba(0,0,0,.4); backdrop-filter: blur(4px);
      animation: tin .25s ease-out; line-height: 1.35; }
    .toast b { color: #ff8a90; }
    .toast.out { opacity: 0; transform: translateX(20px); transition: all .4s; }
    @keyframes tin { from { opacity: 0; transform: translateX(30px); } to { opacity: 1; transform: none; } }
    .frbar { position: fixed; right: 80px; bottom: 96px; z-index: 2147483647; background: rgba(20,20,20,.88);
      border-radius: 24px; padding: 4px 8px; display: flex; gap: 2px; box-shadow: 0 6px 18px rgba(0,0,0,.4); }
    [hidden] { display: none !important; }
  </style>
  <div class="fx"></div>
  <div class="toasts"></div>
  <div class="frbar" hidden></div>
  <button class="fab" title="Birlikdə İzlə (Alt+C)">💬<span class="badge" hidden>0</span></button>
  <aside class="panel" hidden>
    <div class="grip" title="Dartıb eni dəyiş"></div>
    <header><b>Birlikdə <span>İzlə</span></b><button class="x" title="Bağla (Alt+C)">×</button></header>
    <section class="lobby">
      <div class="card" hidden></div>
      <label>Adın</label>
      <input class="nameIn" maxlength="20" placeholder="məs. Ayaz">
      <button class="btn create">Otaq yarat</button>
      <div class="or">— və ya dostunun kodu ilə —</div>
      <div class="row">
        <input class="codeIn" maxlength="6" placeholder="KOD">
        <button class="btn ghost join">Qoşul</button>
      </div>
      <div class="status"></div>
      <div class="hint">İkiniz də eyni saytda eyni videonu açın. Biri otaq yaradır, dəvət linkini dostuna göndərir — vəssalam.</div>
    </section>
    <section class="room" hidden>
      <div class="roominfo">
        <div class="code"><span style="color:#999;font-size:12px">Kod:</span><b class="codeTxt"></b>
          <button class="btn ghost small copy">Kopyala</button></div>
        <button class="btn invite">🔗 Dəvət linkini kopyala</button>
        <div class="meta"><span class="members"></span>
          <button class="btn ghost small cdBtn" title="Hər iki tərəfdə 3-2-1 geri sayım, sonra film başlayır">⏱ 3-2-1</button>
          <button class="btn ghost small leave">Çıx</button></div>
        <div class="place" hidden><span></span><button class="btn small go">Ora keç</button></div>
        <div class="hint videoHint"></div>
      </div>
      <div class="msgs"></div>
      <div class="typing"></div>
      <div class="chips" hidden></div>
      <div class="rbar"></div>
      <form><input class="msgIn" maxlength="500" placeholder="Mesaj yaz..." autocomplete="off">
        <button class="btn" type="submit">➤</button></form>
      <div class="keys">Alt+C chat · Alt+R reaksiya · Enter yaz · vaxta (12:30) kliklə = ora keç</div>
    </section>
  </aside>`;

  const $ = (s) => root.querySelector(s);
  const ui = {
    fab: $('.fab'), badge: $('.badge'), panel: $('.panel'), lobby: $('.lobby'), room: $('.room'),
    nameIn: $('.nameIn'), codeIn: $('.codeIn'), status: $('.status'), codeTxt: $('.codeTxt'),
    members: $('.members'), msgs: $('.msgs'), msgIn: $('.msgIn'), videoHint: $('.videoHint'),
    fx: $('.fx'), toasts: $('.toasts'), frbar: $('.frbar'), typing: $('.typing'), chips: $('.chips'),
    place: $('.place'), card: $('.card'), grip: $('.grip'),
  };

  // Saytın klaviatura qısayolları (boşluq = pauza və s.) chat yazarkən işə düşməsin
  ['keydown', 'keyup', 'keypress'].forEach((ev) => host.addEventListener(ev, (e) => e.stopPropagation()));

  function mount() {
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' && fs.tagName !== 'IFRAME' ? fs : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }
  document.addEventListener('fullscreenchange', () => {
    if (FS && !document.fullscreenElement) exitFs();
    mount();
  });

  // ---------- Köməkçilər ----------
  const bg = (m) => chrome.runtime.sendMessage(m).catch(() => null);
  const send = (data) => { bg({ kind: 'room:send', data }); };
  const stat = (key, n) => { if (S.inRoom) bg({ kind: 'room:stat', key, n }); };
  const toFrames = (m) => bg(Object.assign({ to: 'frames' }, m));
  const who = (m) => String((m && m.n) || 'Dost').slice(0, 20);
  const hhmm = (d = new Date()) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const norm = (u) => String(u || '').split('#')[0].replace(/\/$/, '');
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const status = (t) => { ui.status.textContent = t || ''; };

  // ---------- Tam ekran + yan chat ----------
  let FS = null; // { target, saved: [[el, oldStyle]], addedControls }

  function setImp(el, props) {
    FS.saved.push([el, el.getAttribute('style')]);
    for (const k in props) el.style.setProperty(k, props[k], 'important');
  }

  let resizeT = null;
  function fsLayout() {
    if (!FS) return;
    FS.target.style.setProperty('width', S.open ? `calc(100vw - ${S.w}px)` : '100vw', 'important');
    clearTimeout(resizeT);
    resizeT = setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
  }

  function enterFs(target) {
    FS = { target, saved: [], addedControls: false };
    const de = document.documentElement;
    if (!document.fullscreenElement) de.requestFullscreen().catch(() => {}); // alınmasa da pəncərəni doldurur
    for (let n = target; n && n !== de; n = n.parentElement) {
      const parent = n.parentElement;
      if (!parent) break;
      for (const sib of parent.children) {
        if (sib === n || sib === host || /^(SCRIPT|STYLE|LINK|META)$/.test(sib.tagName)) continue;
        setImp(sib, { display: 'none' });
      }
      if (parent !== de && parent !== document.body) {
        setImp(parent, { transform: 'none', filter: 'none', perspective: 'none', contain: 'none', 'will-change': 'auto' });
      }
    }
    setImp(de, { background: '#000', overflow: 'hidden' });
    if (document.body) setImp(document.body, { background: '#000', overflow: 'hidden' });
    setImp(target, {
      position: 'fixed', top: '0', left: '0', right: 'auto', bottom: 'auto', height: '100vh',
      'max-width': 'none', 'max-height': 'none', 'min-width': '0', 'min-height': '0', margin: '0',
      transform: 'none', 'z-index': '2147483646', background: '#000', border: '0',
    });
    if (target.tagName === 'VIDEO' && !target.controls) { target.controls = true; FS.addedControls = true; }
    mount();
    setOpen(true);
    fsLayout();
  }

  function exitFs() {
    if (!FS) return;
    const f = FS; FS = null;
    for (let i = f.saved.length - 1; i >= 0; i--) {
      const [el, old] = f.saved[i];
      if (old == null) el.removeAttribute('style'); else el.setAttribute('style', old);
    }
    if (f.addedControls) f.target.controls = false;
    f.target.removeAttribute('data-biz-fs-target');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    mount();
    setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || !d.__bizFs || !S.inRoom) return;
    if (d.__bizFs === 'enter') {
      try { e.source.postMessage({ __bizFs: 'ack' }, '*'); } catch (err) {}
      if (FS) return exitFs(); // pleyerin düyməsinə ikinci dəfə basmaq = çıxış
      let target = null;
      if (e.source === window) {
        target = document.querySelector('[data-biz-fs-target]');
      } else {
        let w = e.source;
        try { while (w && w.parent !== window && w.parent !== w) w = w.parent; } catch (err) {}
        target = Array.from(document.querySelectorAll('iframe, frame')).find((f) => f.contentWindow === w) || null;
      }
      if (target) enterFs(target);
    } else if (d.__bizFs === 'exit') {
      exitFs();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (FS && e.key === 'Escape' && !document.fullscreenElement) exitFs();
  }, true);

  function setPartyFlag() {
    if (S.inRoom) document.documentElement.setAttribute('data-biz-party', '1');
    else document.documentElement.removeAttribute('data-biz-party');
    toFrames({ kind: 'partyState', active: S.inRoom });
  }

  // ---------- Panel ----------
  function setOpen(v) {
    S.open = v;
    ui.panel.hidden = !v;
    ui.fab.hidden = v;
    if (v) ui.frbar.hidden = true;
    fsLayout();
    if (v) { S.unread = 0; ui.badge.hidden = true; mount(); setTimeout(() => (S.inRoom ? ui.msgIn : ui.nameIn).focus(), 50); }
  }

  function applyWidth() {
    S.w = Math.round(Math.max(260, Math.min(S.w, window.innerWidth * 0.5)));
    ui.panel.style.width = S.w + 'px';
    fsLayout();
  }
  // Panelin enini dartıb dəyişmək (iframe-lərin üstündə də işləsin deyə pointer capture)
  ui.grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    ui.grip.setPointerCapture(e.pointerId);
    ui.grip.classList.add('on');
    const move = (ev) => { S.w = window.innerWidth - ev.clientX; applyWidth(); };
    const up = () => {
      ui.grip.classList.remove('on');
      ui.grip.removeEventListener('pointermove', move);
      ui.grip.removeEventListener('pointerup', up);
      try { chrome.storage.local.set({ bizW: S.w }); } catch (err) {}
    };
    ui.grip.addEventListener('pointermove', move);
    ui.grip.addEventListener('pointerup', up);
  });
  window.addEventListener('resize', () => { if (S.w > window.innerWidth * 0.5) applyWidth(); });

  function showRoom() {
    ui.lobby.hidden = S.inRoom;
    ui.room.hidden = !S.inRoom;
    if (S.inRoom) { ui.codeTxt.textContent = S.code; ui.card.hidden = true; }
    updateMembers();
    updateVideoHint();
  }

  function updateMembers() { ui.members.textContent = `👥 Otaqda: ${S.memberCount || 1} nəfər`; }

  function updateVideoHint() {
    ui.videoHint.textContent = S.hasVideo ? '🎬 Video tapıldı — play/pause/irəli-geri sinxron olacaq.'
      : '⏳ Bu səhifədə hələ video tapılmadı. Videonu aç, avtomatik tutulacaq.';
  }

  // ---------- Mesajlar ----------
  function addLine(el, countUnread) {
    const atBottom = ui.msgs.scrollHeight - ui.msgs.scrollTop - ui.msgs.clientHeight < 60;
    ui.msgs.appendChild(el);
    if (atBottom) ui.msgs.scrollTop = ui.msgs.scrollHeight;
    if (countUnread && !S.open) { S.unread++; ui.badge.textContent = S.unread; ui.badge.hidden = false; }
    while (ui.msgs.childElementCount > 400) ui.msgs.firstElementChild.remove();
  }

  // Mətndəki vaxtları (12:30, 1:02:45) kliklənən linkə çevir
  const TIME_RE = /\b(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\b/g;
  function richText(el, text) {
    let last = 0, m;
    TIME_RE.lastIndex = 0;
    while ((m = TIME_RE.exec(text))) {
      const sec = (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]);
      if (S.duration && sec > S.duration + 1) continue;
      el.appendChild(document.createTextNode(text.slice(last, m.index)));
      const a = document.createElement('span');
      a.className = 'tl'; a.textContent = m[0]; a.title = 'Hər ikiniz bu ana keçin';
      a.addEventListener('click', () => jumpTo(sec));
      el.appendChild(a);
      last = m.index + m[0].length;
    }
    el.appendChild(document.createTextNode(text.slice(last)));
  }

  function addMsg(name, text, me) {
    const d = document.createElement('div');
    d.className = 'm' + (me ? ' me' : '');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = name;
    d.appendChild(n);
    richText(d, text);
    const tm = document.createElement('span'); tm.className = 'tm'; tm.textContent = hhmm();
    d.appendChild(tm);
    addLine(d, !me);
  }

  function sys(text, countUnread) {
    const d = document.createElement('div'); d.className = 'sys';
    const tm = document.createElement('span'); tm.className = 'tm'; tm.textContent = hhmm() + ' · ';
    d.appendChild(tm); d.appendChild(document.createTextNode(text));
    addLine(d, countUnread);
  }

  // Chat bağlı olanda videonun küncündə qısa bildiriş
  function toast(name, text) {
    if (S.open) return;
    const t = document.createElement('div'); t.className = 'toast';
    if (name) { const b = document.createElement('b'); b.textContent = name + ': '; t.appendChild(b); }
    t.appendChild(document.createTextNode(text.length > 140 ? text.slice(0, 140) + '…' : text));
    ui.toasts.appendChild(t);
    while (ui.toasts.childElementCount > 3) ui.toasts.firstElementChild.remove();
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 450); }, 5000);
  }

  // ---------- "yazır..." ----------
  function renderTyping() {
    const now = Date.now();
    for (const [n, t] of S.typing) if (now - t > 4000) S.typing.delete(n);
    const names = [...S.typing.keys()];
    ui.typing.textContent = names.length ? `${names.join(', ')} yazır...` : '';
  }
  setInterval(renderTyping, 1000);
  ui.msgIn.addEventListener('input', () => {
    if (!S.inRoom || !ui.msgIn.value.trim()) return;
    if (Date.now() - S.lastTypingSent > 2000) { S.lastTypingSent = Date.now(); send({ t: 'typing' }); }
  });

  // ---------- Reaksiyalar ----------
  function flyEmoji(e, name) {
    const span = document.createElement('div'); span.className = 'fly';
    span.textContent = e;
    if (name) { const s = document.createElement('small'); s.textContent = name; span.appendChild(s); }
    const width = window.innerWidth - (S.open ? S.w : 0);
    span.style.left = Math.round(width * (0.12 + Math.random() * 0.7)) + 'px';
    ui.fx.appendChild(span);
    setTimeout(() => span.remove(), 2700);
  }
  function react(e) {
    if (!S.inRoom) return;
    const now = Date.now();
    S.reactTimes = S.reactTimes.filter((t) => now - t < 1000);
    if (S.reactTimes.length >= 3) return; // saniyədə ən çox 3
    S.reactTimes.push(now);
    send({ t: 'react', e });
    flyEmoji(e, null);
    stat('r:' + e);
  }
  function fillReactBar(el) {
    REACTS.forEach((e) => {
      const b = document.createElement('button'); b.className = 'rb'; b.textContent = e; b.type = 'button';
      b.addEventListener('click', () => react(e));
      el.appendChild(b);
    });
  }
  fillReactBar($('.rbar'));
  fillReactBar(ui.frbar);

  // ---------- Pauza səbəbi ----------
  let chipsT = null;
  function showChips() {
    ui.chips.textContent = '';
    REASONS.forEach((r) => {
      const c = document.createElement('button'); c.className = 'chip'; c.type = 'button'; c.textContent = r;
      c.addEventListener('click', () => { sendChat(r); hideChips(); });
      ui.chips.appendChild(c);
    });
    ui.chips.hidden = false;
    clearTimeout(chipsT);
    chipsT = setTimeout(hideChips, 20000);
  }
  function hideChips() { ui.chips.hidden = true; clearTimeout(chipsT); }

  // ---------- 3-2-1 ----------
  function runCountdown(time, by) {
    toFrames({ kind: 'apply', action: 'pause', time });
    const box = document.createElement('div'); box.className = 'cd';
    ui.fx.appendChild(box);
    const steps = ['3', '2', '1', '▶'];
    let i = 0;
    const tick = () => {
      if (i >= steps.length) { box.remove(); return; }
      box.innerHTML = '';
      const b = document.createElement('b'); b.textContent = steps[i]; box.appendChild(b);
      if (by && i === 0) { const s = document.createElement('small'); s.textContent = `${by} geri sayım başlatdı`; box.appendChild(s); }
      if (steps[i] === '▶') toFrames({ kind: 'apply', action: 'play', time });
      i++;
      setTimeout(tick, steps[i - 1] === '▶' ? 700 : 1000);
    };
    tick();
  }
  $('.cdBtn').addEventListener('click', () => {
    if (!S.hasVideo) return sys('Əvvəl videonu aç — video tapılmadı.');
    S.cdPending = true;
    toFrames({ kind: 'cdPrep' });
    setTimeout(() => { S.cdPending = false; }, 3000);
  });

  // ---------- Vaxta keçid (kliklənən vaxt) ----------
  function jumpTo(sec) {
    if (!S.inRoom) return;
    toFrames({ kind: 'apply', action: 'seek', time: sec });
    send({ t: 'video', action: 'seek', time: sec, paused: null });
    sys(`Sən ${fmt(sec)} anına keçdin ⏩`);
  }

  // ---------- Hansı səhifədəyik ----------
  function sendWhere() {
    if (S.inRoom) send({ t: 'where', url: location.href.split('#')[0], title: document.title.slice(0, 80), host: S.role === 'host' });
  }
  function checkPlace() {
    if (!S.inRoom || S.role === 'host' || !S.hostUrl || norm(S.hostUrl) === norm(location.href)) {
      ui.place.hidden = true; return;
    }
    ui.place.querySelector('span').textContent = `📍 ${S.hostName || 'Otaq sahibi'} başqa səhifədədir: ${S.hostTitle || S.hostUrl}`;
    ui.place.hidden = false;
    if (S.promptedUrl !== S.hostUrl) {
      S.promptedUrl = S.hostUrl;
      setOpen(true);
    }
  }
  $('.go').addEventListener('click', () => { if (S.hostUrl) location.href = S.hostUrl; });
  let lastHref = location.href.split('#')[0];
  setInterval(() => {
    const h = location.href.split('#')[0];
    if (h !== lastHref) { lastHref = h; sendWhere(); checkPlace(); }
  }, 2000);

  // ---------- Bağlantı ----------
  function enterRoom(r, restored) {
    S.inRoom = true; S.code = r.code; S.role = r.role; S.name = r.name; S.myId = r.myId; S.memberCount = r.n || 1;
    status('');
    showRoom();
    setPartyFlag();
    if (!restored) {
      sys(r.role === 'host' ? `Otaq hazırdır! Dəvət linkini və ya kodu dostuna göndər: ${r.code}` : `Otağa qoşuldun: ${r.code}`);
    }
    sendWhere();
    send({ t: 'wq' }); // başqaları harada olduğunu bildirsin
  }

  async function startRoom(kind, code) {
    if (S.busy) return;
    S.busy = true;
    status(kind === 'room:create' ? 'Otaq yaradılır...' : 'Qoşulur...');
    const r = await bg({ kind, name: S.name, code });
    S.busy = false;
    if (!r || !r.ok) return status((r && r.error) || 'Alınmadı, yenidən cəhd et.');
    enterRoom(r, false);
  }

  function resetToLobby(msg) {
    S.inRoom = false; S.role = null; S.code = null; S.memberCount = 0;
    S.hostUrl = null; S.waitingFor.clear(); S.typing.clear(); S.pausedForWait = false;
    ui.msgs.textContent = ''; ui.place.hidden = true; hideChips(); renderTyping();
    exitFs();
    showRoom();
    setPartyFlag();
    status(msg || '');
  }

  function showCard(st) {
    if (!st) return;
    const mins = (ms) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} saat ${m % 60} dəq` : `${m} dəq`; };
    const top = Object.entries(st.reacts || {}).sort((a, b) => b[1] - a[1])[0];
    const rows = [
      ['⏱ Otaqda birlikdə', mins(st.end - st.start)],
      ['🎬 Film oynadı', mins(st.watched * 1000)],
      ['💬 Mesajlar', String(st.msgs)],
      ['😀 Ən çox reaksiya', top ? `${top[0]} × ${top[1]}` : '—'],
      ['⏳ Yükləmə gözləməsi', `${st.waits} dəfə`],
    ];
    ui.card.innerHTML = '';
    const h = document.createElement('h3'); h.textContent = '🍿 Film gecəsi bitdi'; ui.card.appendChild(h);
    rows.forEach(([k, v]) => {
      const r = document.createElement('div'); r.className = 'stat';
      const a = document.createElement('span'); a.textContent = k;
      const b = document.createElement('b'); b.textContent = v;
      r.appendChild(a); r.appendChild(b); ui.card.appendChild(r);
    });
    const close = document.createElement('button'); close.className = 'btn ghost small'; close.textContent = 'Bağla';
    close.addEventListener('click', () => { ui.card.hidden = true; });
    ui.card.appendChild(close);
    ui.card.hidden = false;
  }

  function onRoomEvent(ev) {
    if (!S.inRoom) return;
    switch (ev.type) {
      case 'members': S.memberCount = ev.n; updateMembers(); break;
      case 'status': sys(ev.text || 'Bağlantı bərpa olundu.', true); toast(null, ev.text || 'Bağlantı bərpa olundu.'); break;
      case 'empty': sys('Otaqda hələ heç kim yoxdur. Kodu yoxla; dost otaqdadırsa, o yazanda görünəcək.'); break;
      case 'msg': onData(ev.m); break;
    }
  }

  function resumeIfReady() {
    if (S.waitingFor.size || !S.pausedForWait) return;
    S.pausedForWait = false;
    toFrames({ kind: 'apply', action: 'play', time: S.resumeAt });
    sys('▶ Hamı hazırdır, davam edirik', true);
  }

  function onData(d) {
    if (!d || typeof d !== 'object') return;
    switch (d.t) {
      case 'hello':
        sys(`${who(d)} otağa qoşuldu 👋`, true); toast(null, `${who(d)} otağa qoşuldu 👋`);
        sendWhere();
        if (S.role === 'host') setTimeout(() => toFrames({ kind: 'report' }), 800);
        break;
      case 'here': sys(`${who(d)} otaqdadır 👋`); break;
      case 'bye':
        S.typing.delete(who(d)); renderTyping();
        if (d.from && S.waitingFor.delete(d.from)) resumeIfReady();
        sys(`${who(d)} otaqdan çıxdı.`, true); toast(null, `${who(d)} otaqdan çıxdı`);
        break;
      case 'chat': {
        const text = String(d.text || '').slice(0, 500);
        S.typing.delete(who(d)); renderTyping();
        addMsg(who(d), text, false);
        toast(who(d), text);
        stat('msgs');
        break;
      }
      case 'typing': S.typing.set(who(d), Date.now()); renderTyping(); break;
      case 'react': flyEmoji(String(d.e || '').slice(0, 4), who(d)); break;
      case 'cd': sys(`⏱ ${who(d)} geri sayım başlatdı`); runCountdown(d.time, who(d)); break;
      case 'wq': sendWhere(); break;
      case 'where': {
        if (d.host) { S.hostUrl = d.url; S.hostTitle = d.title; S.hostName = who(d); checkPlace(); }
        else if (S.role === 'host' && norm(d.url) !== norm(location.href) && S.seenOther[d.from] !== d.url) {
          S.seenOther[d.from] = d.url;
          sys(`📍 ${who(d)} başqa səhifədədir: ${d.title || d.url}`, true);
        }
        break;
      }
      case 'buf':
        if (d.on) {
          S.waitingFor.set(d.from, who(d));
          if (!S.pausedForWait) { S.pausedForWait = true; toFrames({ kind: 'apply', action: 'pause' }); }
          S.resumeAt = d.time;
          sys(`⏳ ${who(d)} yüklənir, gözləyirik...`, true); toast(null, `⏳ ${who(d)} yüklənir, gözləyirik...`);
          stat('waits');
        } else if (S.waitingFor.delete(d.from)) {
          S.resumeAt = d.time;
          sys(`✅ ${who(d)} hazırdır`);
          resumeIfReady();
        }
        break;
      case 'tick':
        if (d.dur) S.duration = d.dur;
        if (S.role !== 'host' && !S.waitingFor.size) {
          toFrames({ kind: 'drift', target: d.time + (d.paused ? 0 : S.oneWay), hostPaused: d.paused, at: Date.now() });
        }
        break;
      case 'lat': if (S.role === 'host') send({ t: 'latr', id: d.id, for: d.from }); break;
      case 'latr':
        if (d.for === S.myId && S.latSent[d.id]) {
          S.rtts.push((Date.now() - S.latSent[d.id]) / 1000); delete S.latSent[d.id];
          if (S.rtts.length > 7) S.rtts.shift();
          const sorted = [...S.rtts].sort((a, b) => a - b);
          S.oneWay = Math.min(1.5, sorted[Math.floor(sorted.length / 2)] / 2);
        }
        break;
      case 'video': {
        S.waitingFor.clear(); S.pausedForWait = false;
        toFrames({ kind: 'apply', action: d.action, time: d.time, paused: d.paused });
        if (d.action === 'play') { sys(`${who(d)} oynatdı ▶ ${fmt(d.time)}`); hideChips(); }
        else if (d.action === 'pause') { sys(`${who(d)} dayandırdı ⏸ ${fmt(d.time)}`); toast(null, `⏸ ${who(d)} dayandırdı`); }
        else if (d.action === 'seek') sys(`${who(d)} ${fmt(d.time)} anına keçdi ⏩`);
        break;
      }
    }
  }

  // Qonaq hər 15 saniyədən bir yolun uzunluğunu ölçür (sinxron düzəlişi üçün)
  setInterval(() => {
    if (!S.inRoom || S.role === 'host') return;
    const id = Math.random().toString(36).slice(2, 8);
    S.latSent[id] = Date.now();
    send({ t: 'lat', id });
  }, 15000);

  // ---------- Fon prosesi və video frame-lərindən gələnlər ----------
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.to !== 'top') return;
    if (msg.kind === 'toggle') return setOpen(!S.open);
    if (msg.kind === 'getState') return setPartyFlag();
    if (msg.kind === 'room:event') return onRoomEvent(msg.ev);
    if (msg.kind === 'shortcut') return onShortcut(msg.k);
    if (msg.kind !== 'videoEvent') return;

    const a = msg.action;
    if (a === 'found') { S.hasVideo = true; updateVideoHint(); return; }
    if (a === 'blocked') { sys('Brauzer avtomatik oynatmağa icazə vermədi — videoya bir dəfə özün bas.', true); toast(null, 'Videoya bir dəfə özün bas ▶'); return; }
    if (!S.inRoom) return;

    if (a === 'tick') {
      if (msg.dur) S.duration = msg.dur;
      const now = Date.now();
      if (!msg.paused && S.lastTick) stat('watched', Math.min(6, (now - S.lastTick) / 1000));
      S.lastTick = now;
      if (S.role === 'host') send({ t: 'tick', time: msg.time, paused: msg.paused, dur: msg.dur });
      return;
    }
    if (a === 'cdTime') {
      if (!S.cdPending) return;
      S.cdPending = false;
      send({ t: 'cd', time: msg.time });
      sys('⏱ Geri sayım başladı');
      runCountdown(msg.time, null);
      return;
    }
    if (a === 'buffering') { send({ t: 'buf', on: true, time: msg.time }); sys('⏳ Sən yüklənirsən — dostun gözləyir', true); stat('waits'); return; }
    if (a === 'ready') { send({ t: 'buf', on: false, time: msg.time }); return; }

    // Öz play/pause/seek-imiz
    if (a === 'play' || a === 'pause') { S.waitingFor.clear(); S.pausedForWait = false; }
    send({ t: 'video', action: a, time: msg.time, paused: msg.paused });
    if (a === 'play') { sys(`Sən oynatdın ▶ ${fmt(msg.time)}`); hideChips(); }
    else if (a === 'pause') { sys(`Sən dayandırdın ⏸ ${fmt(msg.time)}`); showChips(); }
    else if (a === 'seek') sys(`Sən ${fmt(msg.time)} anına keçdin ⏩`);
  });

  // ---------- Qısayollar ----------
  function onShortcut(k) {
    if (k === 'C') return setOpen(!S.open);
    if (k === 'R') {
      if (!S.inRoom) return;
      if (S.open) { $('.rbar .rb').focus(); return; }
      ui.frbar.hidden = !ui.frbar.hidden;
      return;
    }
    if (k === 'Enter' && S.inRoom) { if (!S.open) setOpen(true); else ui.msgIn.focus(); }
  }
  // Fokus bizim paneldə olanda (video.js host-u "redaktə sahəsi" sayır)
  host.addEventListener('keydown', (e) => {
    if (e.altKey && (e.code === 'KeyC' || e.code === 'KeyR')) { e.preventDefault(); onShortcut(e.code === 'KeyC' ? 'C' : 'R'); }
  });

  // ---------- Düymələr ----------
  function needName() {
    S.name = ui.nameIn.value.trim().slice(0, 20);
    if (!S.name) { status('Əvvəl adını yaz.'); ui.nameIn.focus(); return false; }
    try { chrome.storage.local.set({ bizName: S.name }); } catch (e) {}
    return true;
  }

  function sendChat(text) {
    send({ t: 'chat', text });
    addMsg(S.name, text, true);
    stat('msgs');
  }

  ui.fab.addEventListener('click', () => setOpen(true));
  $('.x').addEventListener('click', () => setOpen(false));
  $('.create').addEventListener('click', () => { if (needName()) startRoom('room:create'); });
  $('.join').addEventListener('click', () => {
    if (!needName()) return;
    const code = ui.codeIn.value.replace(/\s/g, '').toUpperCase();
    if (code.length !== 6) return status('Kod 6 simvoldur.');
    startRoom('room:join', code);
  });
  ui.codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('.join').click(); });
  $('.copy').addEventListener('click', () => {
    navigator.clipboard.writeText(S.code).then(() => { $('.copy').textContent = 'Kopyalandı ✓'; setTimeout(() => ($('.copy').textContent = 'Kopyala'), 1500); }).catch(() => {});
  });
  // Dəvət linki: hazırkı səhifənin ünvanı + #biz-join=KOD. Dost açanda bu səhifəyə gəlir və otağa özü qoşulur.
  function inviteLink() {
    const base = location.href.split('#')[0];
    const h = location.hash.replace(/^#/, '');
    return base + '#' + (h ? h + '&' : '') + 'biz-join=' + S.code;
  }
  $('.invite').addEventListener('click', () => {
    const link = inviteLink();
    const b = $('.invite');
    navigator.clipboard.writeText(link)
      .then(() => { b.textContent = 'Kopyalandı ✓ — dostuna göndər'; setTimeout(() => (b.textContent = '🔗 Dəvət linkini kopyala'), 2000); })
      .catch(() => {});
    sys('Dəvət linki: ' + link);
  });

  $('.leave').addEventListener('click', async () => {
    const r = await bg({ kind: 'room:leave' });
    resetToLobby('');
    showCard(r && r.stats);
  });
  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ui.msgIn.value.trim();
    if (!text || !S.inRoom) return;
    sendChat(text);
    ui.msgIn.value = '';
    hideChips();
  });

  // ---------- Başlanğıc ----------
  mount();
  showRoom();
  try {
    chrome.storage.local.get(['bizName', 'bizW'], (r) => {
      if (r && r.bizName && !ui.nameIn.value) ui.nameIn.value = r.bizName;
      if (r && r.bizW) { S.w = r.bizW; applyWidth(); }
    });
  } catch (e) {}

  // Panel yüklənəndən əvvəl tapılmış videolar da özünü bildirsin
  toFrames({ kind: 'whoHasVideo' });

  const savedName = () => new Promise((res) => {
    try { chrome.storage.local.get('bizName', (r) => res((r && r.bizName) || '')); } catch (e) { res(''); }
  });

  // Ünvanda #biz-join=KOD varsa götür və ünvandan sil (saytın öz linki təmiz qalsın)
  function takeInvite() {
    const m = location.hash.match(/[#&]biz-join=([A-Za-z0-9]{6})/);
    if (!m) return null;
    let rest = location.hash.replace(/[#&]?biz-join=[A-Za-z0-9]{6}/, '');
    if (rest && !rest.startsWith('#')) rest = '#' + rest;
    if (rest === '#') rest = '';
    try { history.replaceState(history.state, '', location.pathname + location.search + rest); } catch (e) {}
    return m[1].toUpperCase();
  }

  async function handleInvite(code) {
    if (!code || S.busy) return;
    if (S.inRoom && S.code === code) return setOpen(true);
    setOpen(true);
    const name = ui.nameIn.value.trim() || await savedName();
    if (S.inRoom) { bg({ kind: 'room:leave' }); resetToLobby(''); }
    ui.codeIn.value = code;
    if (!name) {
      status('Dəvət linki ilə gəldin! Adını yaz və Qoşul bas.');
      ui.nameIn.focus();
      return;
    }
    ui.nameIn.value = name; S.name = name;
    startRoom('room:join', code);
  }

  // Səhifə yenilənsə və ya başqa səhifəyə keçsən, otaq fon prosesində yaşayır — davam edirik
  const invite = takeInvite();
  bg({ kind: 'room:status' }).then((r) => {
    if (r && r.inRoom) { ui.nameIn.value = r.name; enterRoom(r, true); sys(`Otaqdasan: ${r.code}`); }
    if (invite) handleInvite(invite);
  });
  // Eyni saytda link açılanda səhifə yenilənmir, yalnız # dəyişir
  window.addEventListener('hashchange', () => handleInvite(takeInvite()));
})();
