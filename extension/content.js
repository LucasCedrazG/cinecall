// CineCall Sync — roda na página do serviço de streaming.
// Observa o player de vídeo, avisa a sala quando você dá play/pausa/avança,
// e aplica no seu player o que os outros fizeram.
(() => {
  if (window.__cinecallSync) return;
  window.__cinecallSync = true;

  const host = location.hostname;
  const SERVICE =
    host.includes('netflix') ? 'Netflix' :
    host.includes('primevideo') || host.includes('amazon') ? 'Prime Video' :
    host.includes('disneyplus') ? 'Disney+' :
    host.includes('max.com') ? 'Max' :
    host.includes('globoplay') ? 'Globoplay' : 'Streaming';
  const isNetflix = SERVICE === 'Netflix';

  let port = null;
  let joined = false;
  let room = '';
  let shared = null;        // { url, title, service, playing, time, by, receivedAt }
  const expected = {};      // eventos que nós mesmos causamos e devem ser ignorados: { play|pause|seeked: até quando }
  let busyUntil = 0;        // evita correções automáticas logo depois de um comando
  let video = null;
  let lastUrl = canonicalUrl();

  /* ---------- conexão com o serviço da extensão ---------- */
  function connectPort() {
    port = chrome.runtime.connect({ name: 'cinecall' });
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      joined = false;
      port = null;
      setTimeout(connectPort, 1500); // o serviço pode ter reiniciado
    });
  }
  function sync(data) {
    if (!port || !joined) return;
    try { port.postMessage({ type: 'sync', data }); } catch {}
  }

  function onMessage(msg) {
    if (msg.type === 'status') {
      if (msg.status.state === 'off') { joined = false; ui.hide(); }
      else if (msg.status.state === 'error') { joined = false; ui.show(); ui.setStatus('erro', msg.status.message); }
      return;
    }
    if (msg.type === 'joined') {
      joined = true;
      lastPresence = '';
      setTimeout(() => reportPresence(true), 500);
      room = msg.room;
      ui.show();
      ui.setStatus('ok', `Sala ${room}`);
      setShared(msg.stream);
      if (shared && shared.url === canonicalUrl()) applyShared(true);
      else if (shared) ui.offer(shared);
      else if (video && !video.paused) announce(); // ninguém abriu nada ainda: mostra o que estou vendo
      return;
    }
    if (msg.type === 'state') {
      setShared(msg.state);
      const verbs = { open: 'abriu', play: 'deu play', pause: 'pausou' };
      if (verbs[msg.action]) ui.notice(msg.action === 'open' ? `${msg.by} abriu ${msg.state.title}` : `${msg.by} ${verbs[msg.action]}`);
      applyShared(true);
      return;
    }
    if (msg.type === 'count') ui.setCount(msg.n);
    if (msg.type === 'denied') { ui.notice(msg.msg); applyShared(true); }
  }

  /* ---------- o player da página ---------- */
  function canonicalUrl() {
    if (isNetflix) {
      const m = location.pathname.match(/\/watch\/(\d+)/);
      return m ? `https://www.netflix.com/watch/${m[1]}` : location.origin + location.pathname;
    }
    return location.origin + location.pathname;
  }
  function pageTitle() {
    const nf = document.querySelector('[data-uia="video-title"]');
    if (nf && nf.innerText.trim()) return nf.innerText.replace(/\s+/g, ' ').trim();
    const t = document.title.replace(/\s*[|\-–]\s*(Netflix|Prime Video|Disney\+|Max|Globoplay).*$/i, '').trim();
    return t && !/^(Netflix|Prime Video|Disney\+|Max|Globoplay)$/i.test(t) ? t : `${SERVICE} (${location.pathname.split('/').pop()})`;
  }
  // O vídeo principal é o maior vídeo visível que já tem duração
  function findVideo() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && v.readyState > 0 && v.duration > 30) { best = v; bestArea = area; }
    }
    return best;
  }
  function bind(v) {
    if (video === v) return;
    if (video) for (const ev of ['play', 'pause', 'seeked']) video.removeEventListener(ev, onLocal);
    video = v;
    if (!video) return;
    for (const ev of ['play', 'pause', 'seeked']) video.addEventListener(ev, onLocal);
    if (shared && shared.url === canonicalUrl()) applyShared(true);
  }

  function cmd(name, time) {
    const now = performance.now();
    expected[name === 'seek' ? 'seeked' : name] = now + 2000;
    busyUntil = now + 1500;
    if (isNetflix) { window.postMessage({ __cinecall: true, cmd: name, time }, '*'); return; }
    if (!video) return;
    if (name === 'seek') video.currentTime = time;
    else if (name === 'play') video.play().catch(() => ui.notice('Clique no vídeo para liberar o play.'));
    else if (name === 'pause') video.pause();
  }

  const sharedTime = () => !shared ? 0 : shared.playing ? shared.time + (performance.now() - shared.receivedAt) / 1000 : shared.time;
  function setShared(st) { shared = st ? { ...st, receivedAt: performance.now() } : null; }

  function applyShared(force) {
    if (!shared || !video) return;
    if (shared.url !== canonicalUrl()) { ui.offer(shared); return; }
    ui.clearOffer();
    const target = sharedTime();
    if (Math.abs(video.currentTime - target) > (force ? 1 : 2)) cmd('seek', target);
    if (shared.playing && video.paused) cmd('play');
    if (!shared.playing && !video.paused) cmd('pause');
  }

  // Status no perfil do site ("Assistindo X na Netflix"): manda o título atual de tempos em tempos
  let lastPresence = '';
  function reportPresence(force) {
    if (!port || !joined) return;
    const data = video && video.isConnected ? { title: pageTitle(), service: SERVICE } : { title: '' };
    const key = JSON.stringify(data);
    if (!force && key === lastPresence) return;
    lastPresence = key;
    try { port.postMessage({ type: 'presence', data }); } catch {}
  }
  setInterval(() => reportPresence(false), 5000);
  window.addEventListener('pagehide', () => { if (port && joined) try { port.postMessage({ type: 'presence', data: { title: '' } }); } catch {} });

  function announce() {
    if (!video) return;
    const data = { action: 'open', url: canonicalUrl(), title: pageTitle(), service: SERVICE, playing: !video.paused, time: video.currentTime };
    setShared({ ...data, by: 'você' });
    sync(data);
    ui.clearOffer();
  }

  function onLocal(e) {
    if (!joined) return;
    if (expected[e.type] && performance.now() < expected[e.type]) { delete expected[e.type]; return; } // eco do nosso comando
    const t = video.currentTime;
    if (!shared || shared.url !== canonicalUrl()) {
      if (e.type === 'play') announce(); // comecei a ver outro título: avisa a sala
      return;
    }
    if (e.type === 'play' && !shared.playing) emit('play', t);
    else if (e.type === 'pause' && shared.playing) emit('pause', t);
    else if (e.type === 'seeked' && Math.abs(t - sharedTime()) > 1.5) emit(video.paused ? 'pause' : 'play', t);
  }
  function emit(action, time) {
    setShared({ ...shared, playing: action === 'play', time });
    sync({ action, time });
  }

  // Procura o player (as páginas trocam o vídeo ao mudar de episódio) e corrige desvios
  setInterval(() => {
    bind(findVideo());
    const url = canonicalUrl();
    if (url !== lastUrl) {
      lastUrl = url;
      if (shared && shared.url !== url) ui.offer(shared);
    }
    if (!joined || !shared || !video || performance.now() < busyUntil) return;
    if (shared.url !== url) return;
    if (shared.playing && !video.paused && Math.abs(video.currentTime - sharedTime()) > 2.5) cmd('seek', sharedTime());
  }, 1000);

  /* ---------- aviso flutuante na página ---------- */
  const ui = (() => {
    const hostEl = document.createElement('div');
    hostEl.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;';
    const root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .box { font: 500 13px/1.4 system-ui, sans-serif; color: #f6eedc; background: rgba(22,23,58,.92);
          border: 1px solid #383b74; border-radius: 14px; padding: 10px 12px; max-width: 300px;
          box-shadow: 0 10px 30px rgba(0,0,0,.4); display: flex; flex-direction: column; gap: 6px; }
        .row { display: flex; align-items: center; gap: 8px; }
        .dot { width: 9px; height: 9px; border-radius: 50%; background: #f5c84c; flex: none; }
        .dot.erro { background: #ff6b8a; }
        .brand { font-weight: 700; }
        .muted { color: #a3a2c9; }
        .notice { color: #f5c84c; }
        button { font: 600 13px system-ui, sans-serif; background: #f5c84c; color: #16173a; border: 0;
          border-radius: 9px; padding: 7px 10px; cursor: pointer; }
        button.ghost { background: transparent; color: #f6eedc; border: 1px solid #383b74; }
        .actions { display: flex; gap: 6px; flex-wrap: wrap; }
        .min { margin-left: auto; background: none; color: #a3a2c9; padding: 0 4px; font-size: 16px; }
      </style>
      <div class="box">
        <div class="row"><span class="dot"></span><span class="brand">CineCall</span><span class="muted status"></span><button class="min" title="Minimizar">–</button></div>
        <div class="details">
          <div class="notice" hidden></div>
          <div class="offer" hidden>
            <div class="offer-text"></div>
            <div class="actions"><button class="go">Ir para esse título</button><button class="ghost mine">Mostrar o meu</button></div>
          </div>
        </div>
      </div>`;
    const $ = (s) => root.querySelector(s);
    let noticeTimer = null;
    let minimized = false;
    let count = 0;
    let statusText = '';
    $('.min').onclick = () => { minimized = !minimized; $('.details').hidden = minimized; $('.min').textContent = minimized ? '+' : '–'; };
    $('.go').onclick = () => { if (shared?.url) location.href = shared.url; };
    $('.mine').onclick = () => announce();
    function place() { (document.fullscreenElement || document.body).appendChild(hostEl); }
    document.addEventListener('fullscreenchange', place);
    const render = () => { $('.status').textContent = statusText + (count > 1 ? `, ${count} com a extensão` : ''); };
    return {
      show() { if (!hostEl.isConnected) place(); hostEl.hidden = false; },
      hide() { hostEl.hidden = true; },
      setStatus(kind, text) { $('.dot').classList.toggle('erro', kind === 'erro'); statusText = text; render(); },
      setCount(n) { count = n; render(); },
      notice(text) {
        const n = $('.notice');
        n.textContent = text;
        n.hidden = false;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { n.hidden = true; }, 5000);
      },
      offer(st) {
        $('.offer-text').textContent = `${st.by} está assistindo ${st.title}.`;
        $('.offer').hidden = false;
        $('.mine').hidden = !video;
      },
      clearOffer() { $('.offer').hidden = true; },
    };
  })();

  connectPort();
})();
