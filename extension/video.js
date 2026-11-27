// Hər frame-də işləyir: səhifədəki əsas videonu tapır, play/pause/seek/yüklənmə hadisələrini göndərir,
// dostdan gələn əmrləri videoya tətbiq edir, vaxt fərqini hiss etdirmədən düzəldir.
(() => {
  if (window.__bizVideoLoaded) return;
  window.__bizVideoLoaded = true;

  let video = null;
  let suppressUntil = 0;   // uzaqdan gələn əmri tətbiq edəndə öz hadisələrimizi geri göndərməyək
  let seekTimer = null;
  let bufTimer = null, buffering = false;
  let mismatch = 0;        // dostla "pauza/oynayır" fərqi neçə yoxlamadır davam edir

  const send = (data) => {
    try { chrome.runtime.sendMessage(Object.assign({ to: 'top', kind: 'videoEvent' }, data)).catch(() => {}); } catch (e) {}
  };
  const quiet = (ms = 900) => { suppressUntil = Date.now() + ms; };
  const inParty = () => document.documentElement.getAttribute('data-biz-party') === '1';

  function biggestVideo() {
    let best = null, bestArea = 0;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { best = v; bestArea = area; }
    });
    return bestArea > 2000 ? best : null;
  }

  const onPlay = () => { if (Date.now() > suppressUntil) send({ action: 'play', time: video.currentTime }); };
  const onPause = () => {
    if (Date.now() > suppressUntil && !video.seeking) send({ action: 'pause', time: video.currentTime });
  };
  const onSeeked = () => {
    if (Date.now() <= suppressUntil) return;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => send({ action: 'seek', time: video.currentTime, paused: video.paused }), 350);
  };
  // Yüklənmə: 1,5 saniyədən qısa donmalara reaksiya vermirik
  const onWaiting = () => {
    if (video.paused) return;
    clearTimeout(bufTimer);
    bufTimer = setTimeout(() => {
      if (video && !video.paused && video.readyState < 3 && !buffering) {
        buffering = true;
        send({ action: 'buffering', time: video.currentTime });
      }
    }, 1500);
  };
  const onReady = () => {
    clearTimeout(bufTimer);
    if (buffering) { buffering = false; send({ action: 'ready', time: video.currentTime }); }
  };

  const EVENTS = { play: onPlay, pause: onPause, seeked: onSeeked, waiting: onWaiting, playing: onReady, canplay: onReady };
  function attach(v) {
    if (video === v) return;
    if (video) for (const k in EVENTS) video.removeEventListener(k, EVENTS[k]);
    video = v;
    if (!video) return;
    for (const k in EVENTS) video.addEventListener(k, EVENTS[k]);
    send({ action: 'found' });
  }

  // Sonradan yüklənən iframe otaq vəziyyətini soruşur
  try { chrome.runtime.sendMessage({ to: 'top', kind: 'getState' }).catch(() => {}); } catch (e) {}

  setInterval(() => attach(biggestVideo()), 1500);
  attach(biggestVideo());

  // Hər 5 saniyədən bir vəziyyət: sinxron düzəlişi və statistika üçün
  setInterval(() => {
    if (!video || !inParty()) return;
    send({ action: 'tick', time: video.currentTime, paused: video.paused, dur: video.duration || 0, buf: buffering });
  }, 5000);

  // Qısayollar: fokus pleyerin (iframe) içində olsa da işləsin
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    const editable = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.id === 'birlikde-izle-root');
    let k = null;
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyC' || e.code === 'KeyR')) k = e.code === 'KeyC' ? 'C' : 'R';
    else if (e.key === 'Enter' && !e.altKey && !e.ctrlKey && !e.shiftKey && !editable && inParty()) k = 'Enter';
    if (!k) return;
    e.preventDefault(); e.stopPropagation();
    try { chrome.runtime.sendMessage({ to: 'top', kind: 'shortcut', k }).catch(() => {}); } catch (err) {}
  }, true);

  function setRate(r) { if (video && Math.abs(video.playbackRate - r) > 0.001) video.playbackRate = r; }
  function playSafe() {
    const p = video.play();
    if (p && p.catch) p.catch(() => send({ action: 'blocked' }));
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.to !== 'frames') return;
    if (msg.kind === 'partyState') {
      // fs-main.js (səhifə dünyası) bu atributa baxıb tam ekranı tutur
      if (msg.active) document.documentElement.setAttribute('data-biz-party', '1');
      else { document.documentElement.removeAttribute('data-biz-party'); setRate(1); }
      return;
    }
    if (!video) return;
    if (msg.kind === 'whoHasVideo') { send({ action: 'found' }); return; }

    if (msg.kind === 'report') {
      send({ action: 'sync', time: video.currentTime, paused: video.paused });
      return;
    }

    if (msg.kind === 'cdPrep') { // 3-2-1: əvvəl dayan, vaxtı bildir
      quiet(); if (!video.paused) video.pause(); setRate(1);
      send({ action: 'cdTime', time: video.currentTime });
      return;
    }

    if (msg.kind === 'drift') { // Hiss etdirmədən sinxron
      if (video.seeking || video.readyState < 3 || buffering || Date.now() < suppressUntil) return;
      const target = msg.hostPaused ? msg.target : msg.target + (Date.now() - msg.at) / 1000;
      if (msg.hostPaused !== video.paused) {
        if (++mismatch < 2) return;  // bir yoxlamalıq fərq təsadüf ola bilər
        mismatch = 0; quiet(1500); setRate(1);
        if (Math.abs(video.currentTime - target) > 1.2) video.currentTime = target;
        if (msg.hostPaused) video.pause(); else playSafe();
        return;
      }
      mismatch = 0;
      const diff = target - video.currentTime; // + = geri qalırıq
      const ad = Math.abs(diff);
      if (video.paused) { if (ad > 1.5) { quiet(); video.currentTime = target; } return; }
      if (ad > 3) { quiet(); setRate(1); video.currentTime = target; }
      else if (ad > 1) setRate(diff > 0 ? 1.08 : 0.92);
      else if (ad > 0.3) setRate(diff > 0 ? 1.05 : 0.95);
      else setRate(1);
      return;
    }

    if (msg.kind !== 'apply') return;

    quiet();
    setRate(1);
    const t = typeof msg.time === 'number' ? msg.time : null;
    if (t !== null && Math.abs(video.currentTime - t) > 1.2) video.currentTime = t;

    const wantPaused = msg.action === 'pause' ? true
      : msg.action === 'play' ? false
      : typeof msg.paused === 'boolean' ? msg.paused : null;

    if (wantPaused === true && !video.paused) video.pause();
    if (wantPaused === false && video.paused) playSafe();
  });
})();
