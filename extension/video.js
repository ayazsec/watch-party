// Detects a player and applies worker commands in this isolated frame.
(() => {
  if (globalThis.__bizVideoLoaded) return;
  globalThis.__bizVideoLoaded = true;

  let video = null;
  let active = false;
  let suppressUntil = 0;
  let seekTimer, bufferTimer, effectTimer;
  let buffering = false;
  let mismatch = 0;
  const effects = new Set();
  const reactions = ['😂', '😱', '❤️', '🔥', '👏', '😢'];

  function send(data) {
    void chrome.runtime.sendMessage({ to: 'top', kind: 'videoEvent', ...data }).catch(() => {});
  }

  function visibleArea(candidate) {
    const { left, top, right, bottom } = candidate.getBoundingClientRect();
    if (getComputedStyle(candidate).visibility !== 'visible') return 0;
    const width = Math.max(0, Math.min(right, innerWidth) - Math.max(left, 0));
    const height = Math.max(0, Math.min(bottom, innerHeight) - Math.max(top, 0));
    return Math.min(100000000, Math.round(width * height));
  }

  function biggestVideo() {
    let best = null, bestArea = 2000;
    for (const candidate of document.querySelectorAll('video')) {
      const area = visibleArea(candidate);
      if (area > bestArea) {
        best = candidate;
        bestArea = area;
      }
    }
    return best;
  }

  const quiet = (ms = 900) => { suppressUntil = Date.now() + ms; };
  const userEvent = () => active && Date.now() > suppressUntil;
  const events = {
    play: () => { if (userEvent()) send({ action: 'play', time: video.currentTime }); },
    pause: () => { if (userEvent() && !video.seeking && !buffering) send({ action: 'pause', time: video.currentTime }); },
    seeked: () => {
      if (!userEvent()) return;
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        if (userEvent() && video) send({ action: 'seek', time: video.currentTime, paused: video.paused });
      }, 350);
    },
    waiting: () => {
      if (!active || video.paused) return;
      clearTimeout(bufferTimer);
      bufferTimer = setTimeout(() => {
        if (active && video && !video.paused && video.readyState < 3 && !buffering) {
          buffering = true;
          send({ action: 'buffering', time: video.currentTime });
        }
      }, 1500);
    },
    canplay: ready,
    playing: ready,
  };

  function ready() {
    clearTimeout(bufferTimer);
    if (!buffering) return;
    buffering = false;
    if (active) send({ action: 'ready', time: video.currentTime });
  }

  function attach(next) {
    if (video === next) return;
    clearTimeout(seekTimer);
    if (video) {
      ready();
      setRate(1);
      for (const [name, handler] of Object.entries(events)) video.removeEventListener(name, handler);
    }
    video = next;
    if (!video) return;
    for (const [name, handler] of Object.entries(events)) video.addEventListener(name, handler);
  }

  window.addEventListener('keydown', (e) => {
    const target = e.target;
    const editable = target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(target?.tagName);
    if (!active || !e.isTrusted || e.repeat || e.key !== 'Enter' || editable ||
        e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.defaultPrevented) return;
    void chrome.runtime.sendMessage({ to: 'top', kind: 'shortcut', k: 'Enter' }).catch(() => {});
  });

  function clearEffects() {
    clearInterval(effectTimer);
    for (const node of effects) node.remove();
    effects.clear();
  }

  function displayEffect(text, move, duration) {
    if (!active || !video || effects.size >= 8) return;
    const fullscreen = document.fullscreenElement;
    if (fullscreen?.tagName === 'VIDEO' || fullscreen?.tagName === 'IFRAME') return;
    const node = document.createElement('div');
    node.textContent = text;
    Object.assign(node.style, {
      position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
      left: move ? (15 + Math.random() * 65) + '%' : '50%',
      top: move ? '75%' : '45%', transform: 'translate(-50%, -50%)',
      color: '#fff', font: move ? '48px system-ui' : '800 112px system-ui',
      textShadow: '0 3px 16px #000, 0 0 30px #b91327',
    });
    (fullscreen || document.documentElement).append(node);
    effects.add(node);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.animate([
        { opacity: 0, transform: 'translate(-50%, -30%) scale(.75)' },
        { opacity: 1, offset: .15 },
        { opacity: 0, transform: move ? 'translate(-50%, -32vh)' : 'translate(-50%, -50%) scale(1.08)' },
      ], { duration, easing: 'ease-out' });
    }
    setTimeout(() => { effects.delete(node); node.remove(); }, duration);
  }

  function displayCountdown() {
    clearInterval(effectTimer);
    const steps = ['3', '2', '1', '▶'];
    displayEffect(steps.shift(), false, 950);
    effectTimer = setInterval(() => {
      displayEffect(steps.shift(), false, 950);
      if (!steps.length) clearInterval(effectTimer);
    }, 1000);
  }

  function setRate(rate) {
    if (video && Math.abs(video.playbackRate - rate) > .001) video.playbackRate = rate;
  }

  function seek(time, tolerance) {
    if (!Number.isFinite(time)) return;
    const target = Math.max(0, Math.min(time, Number.isFinite(video.duration) ? video.duration : Infinity));
    if (Math.abs(video.currentTime - target) > tolerance) video.currentTime = target;
  }

  function playSafe() {
    const target = video;
    void target.play()?.catch(() => { if (active && video === target) send({ action: 'blocked' }); });
  }

  function drift(msg) {
    if (video.seeking || video.readyState < 3 || buffering || Date.now() < suppressUntil) return;
    const time = msg.target + (msg.hostPaused ? 0 : Math.max(0, Date.now() - msg.at) / 1000);
    if (msg.hostPaused !== video.paused) {
      if (++mismatch < 2) return;
      mismatch = 0;
      quiet(1500);
      setRate(1);
      seek(time, 1.2);
      if (msg.hostPaused) video.pause(); else playSafe();
      return;
    }
    mismatch = 0;
    const diff = time - video.currentTime;
    const gap = Math.abs(diff);
    if (video.paused) { if (gap > 1.5) { quiet(); seek(time, 1.5); } return; }
    if (gap > 3) { quiet(); setRate(1); seek(time, 3); }
    else if (gap > 1) setRate(diff > 0 ? 1.08 : .92);
    else if (gap > .3) setRate(diff > 0 ? 1.05 : .95);
    else setRate(1);
  }

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab || msg?.to !== 'frames') return;
    if (msg.kind === 'partyState') {
      active = msg.active === true;
      if (!active) { setRate(1); clearEffects(); ready(); }
      return;
    }
    if (msg.kind === 'whoHasVideo') { discover(true); return; }
    if (!video || !active) return;
    if (msg.kind === 'effect') {
      if (msg.effect === 'countdown') displayCountdown();
      if (msg.effect === 'reaction' && reactions.includes(msg.emoji)) displayEffect(msg.emoji, true, 2200);
      return;
    }
    if (msg.kind === 'cdPrep') {
      quiet();
      if (!video.paused) video.pause();
      setRate(1);
      send({ action: 'cdTime', time: video.currentTime });
      return;
    }
    if (msg.kind === 'drift') { drift(msg); return; }
    if (msg.kind !== 'apply') return;
    quiet();
    setRate(1);
    seek(msg.time, msg.action === 'seek' ? .05 : 1.2);
    const paused = msg.action === 'pause' || (msg.action === 'seek' && msg.paused === true);
    const playing = msg.action === 'play' || (msg.action === 'seek' && msg.paused === false);
    if (paused && !video.paused) video.pause();
    if (playing && video.paused) playSafe();
  });

  let reportedArea;
  function discover(force = false) {
    attach(biggestVideo());
    const area = video ? visibleArea(video) : 0;
    if (!force && reportedArea === area) return;
    reportedArea = area;
    void chrome.runtime.sendMessage({ to: 'top', kind: 'playerDiscovery', area }).catch(() => {});
  }

  discover(true);
  setInterval(discover, 1500);
  setInterval(() => {
    if (video && active) send({ action: 'tick', time: video.currentTime, paused: video.paused, dur: Number.isFinite(video.duration) && video.duration <= 604800 ? video.duration : 0 });
  }, 5000);
})();
