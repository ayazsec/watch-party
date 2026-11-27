// Səhifənin öz dünyasında (MAIN world) işləyir.
// Otaqdayıqsa, pleyerin "tam ekran" çağırışını tuturuq: əvəzində üst səhifə özü tam ekran olur,
// video solda, chat sağda qalır (Netflix Party kimi).
(() => {
  if (window.__bizFsPatched) return;
  window.__bizFsPatched = true;

  const active = () => {
    const de = document.documentElement;
    return !!de && de.getAttribute('data-biz-party') === '1';
  };
  const P = Element.prototype;
  const D = Document.prototype;
  const origReq = P.requestFullscreen;
  const origWkReq = P.webkitRequestFullscreen || P.webkitRequestFullScreen;
  const origExit = D.exitFullscreen;
  const origWkExit = D.webkitExitFullscreen || D.webkitCancelFullScreen;

  let pending = null;
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.__bizFs === 'ack' && pending) {
      clearTimeout(pending.t);
      const p = pending; pending = null;
      p.resolve();
    }
  });

  function request(el, orig, args) {
    const isPage = el === document.documentElement || el === document.body;
    if (!active() || isPage) return orig ? orig.apply(el, args) : undefined;
    return new Promise((resolve, reject) => {
      document.querySelectorAll('[data-biz-fs-target]').forEach((x) => x.removeAttribute('data-biz-fs-target'));
      el.setAttribute('data-biz-fs-target', '1');
      // Üst səhifə cavab verməsə, adi tam ekrana qayıdırıq
      const t = setTimeout(() => {
        pending = null;
        el.removeAttribute('data-biz-fs-target');
        try { Promise.resolve(orig && orig.apply(el, args)).then(resolve, reject); } catch (err) { reject(err); }
      }, 400);
      pending = { t, resolve };
      window.top.postMessage({ __bizFs: 'enter' }, '*');
    });
  }

  function exit(orig, ctx, args) {
    if (active() && !document.fullscreenElement && !document.webkitFullscreenElement) {
      window.top.postMessage({ __bizFs: 'exit' }, '*');
      return Promise.resolve();
    }
    return orig ? orig.apply(ctx, args) : Promise.resolve();
  }

  if (origReq) P.requestFullscreen = function (...a) { return request(this, origReq, a); };
  if (origWkReq) {
    P.webkitRequestFullscreen = function (...a) { return request(this, origWkReq, a); };
    P.webkitRequestFullScreen = P.webkitRequestFullscreen;
  }
  if (origExit) D.exitFullscreen = function (...a) { return exit(origExit, this, a); };
  if (origWkExit) {
    D.webkitExitFullscreen = function (...a) { return exit(origWkExit, this, a); };
    D.webkitCancelFullScreen = D.webkitExitFullscreen;
  }
})();
