'use strict';
/* CineCall — áudio inteligente e janela flutuante
 * - Supressão de ruído com IA (RNNoise rodando em WebAssembly, dentro do navegador)
 * - Apertar para falar e tecla de mutar configuráveis
 * - Janela flutuante (Document Picture-in-Picture) com as câmeras por cima de qualquer janela
 * Depende de app.js e social.js.
 */
window.AudioTools = (() => {
  const RN_ID = '@sapphi-red/web-noise-suppressor/rnnoise';
  settings.pttMode = settings.pttMode === 'ptt' ? 'ptt' : 'off';
  settings.pttKey = settings.pttKey || 'Space';
  settings.muteKey = settings.muteKey || 'KeyM';
  settings.nsAdvanced = !!settings.nsAdvanced;

  /* ---------------- supressão de ruído ---------------- */
  const ns = { ctx: null, wasm: null, loading: null, failed: false };
  async function loadNs() {
    if (ns.ctx && ns.wasm) return true;
    if (ns.loading) return ns.loading;
    ns.loading = (async () => {
      if (!window.AudioWorkletNode || !window.WebAssembly) throw new Error('sem suporte');
      const C = window.AudioContext || window.webkitAudioContext;
      ns.ctx = new C({ sampleRate: 48000 }); // o RNNoise trabalha em 48 kHz
      const simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
      const [wasm] = await Promise.all([
        fetch(simd ? '/vendor/rnnoise/rnnoise_simd.wasm' : '/vendor/rnnoise/rnnoise.wasm').then((r) => { if (!r.ok) throw new Error('wasm'); return r.arrayBuffer(); }),
        ns.ctx.audioWorklet.addModule('/vendor/rnnoise/worklet.js'),
      ]);
      ns.wasm = wasm;
      return true;
    })();
    try { return await ns.loading; }
    catch (e) {
      console.warn('rnnoise', e);
      ns.failed = true;
      ns.loading = null;
      return false;
    }
  }
  ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => ns.ctx?.state === 'suspended' && ns.ctx.resume().catch(() => {})));

  // Recebe a trilha crua do microfone e devolve a trilha limpa (ou a crua, se a supressão estiver desligada)
  async function wrapMic(raw) {
    if (!raw || !settings.nsAdvanced) return raw;
    if (!(await loadNs())) {
      toast('A supressão de ruído com IA não funciona neste navegador. Usando o filtro normal.', 6000);
      settings.nsAdvanced = false;
      saveSettings();
      $('#ns-advanced').checked = false;
      return raw;
    }
    try {
      if (ns.ctx.state === 'suspended') ns.ctx.resume().catch(() => {});
      const src = ns.ctx.createMediaStreamSource(new MediaStream([raw]));
      const hp = ns.ctx.createBiquadFilter(); // corta o ronco grave (ventilador, ar-condicionado)
      hp.type = 'highpass';
      hp.frequency.value = 85;
      const rn = new AudioWorkletNode(ns.ctx, RN_ID, { processorOptions: { maxChannels: 1, wasmBinary: ns.wasm.slice(0) } });
      const dest = ns.ctx.createMediaStreamDestination();
      src.connect(hp).connect(rn).connect(dest);
      const track = dest.stream.getAudioTracks()[0];
      track._raw = raw;
      const stopClean = track.stop.bind(track);
      track.stop = () => {
        stopClean();
        raw.stop();
        try { rn.port.postMessage('destroy'); } catch {}
        src.disconnect();
        rn.disconnect();
      };
      return track;
    } catch (e) {
      console.warn('rnnoise node', e);
      return raw;
    }
  }

  $('#ns-advanced').checked = settings.nsAdvanced;
  $('#ns-advanced').onchange = async (e) => {
    settings.nsAdvanced = e.target.checked;
    saveSettings();
    if (state.micTrack) {
      const ok = await setMicrophone(settings.micId, false); // reabre o microfone com o novo filtro
      if (ok && settings.nsAdvanced) toast('Supressão de ruído com IA ligada.');
      if (settings.pttMode === 'ptt' && state.micTrack) { state.micTrack.enabled = pttHeld; state.media.mic = pttHeld; emitMedia(); }
    }
  };

  /* ---------------- teclas ---------------- */
  const KEY_NAMES = { Space: 'Espaço', Backquote: '`', CapsLock: 'Caps Lock', ShiftLeft: 'Shift esq.', ShiftRight: 'Shift dir.', ControlLeft: 'Ctrl esq.', ControlRight: 'Ctrl dir.', AltLeft: 'Alt', AltRight: 'Alt Gr', Tab: 'Tab', Enter: 'Enter' };
  const keyName = (code) => KEY_NAMES[code] || code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ').replace(/^Arrow/, 'Seta ').replace(/^F(\d+)$/, 'F$1');
  const RESERVED = ['KeyV', 'KeyS', 'KeyC', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Escape'];
  const typing = (e) => e.target.closest?.('input, textarea, select, [contenteditable]');
  const isMuteKey = (e) => settings.pttMode !== 'ptt' && e.code === settings.muteKey;
  const isPttKey = (e) => settings.pttMode === 'ptt' && e.code === settings.pttKey;

  let capturing = null; // 'ptt' | 'mute'
  function renderKeys() {
    $('#ptt-key').textContent = capturing === 'ptt' ? 'Aperte uma tecla…' : keyName(settings.pttKey);
    $('#mute-key').textContent = capturing === 'mute' ? 'Aperte uma tecla…' : keyName(settings.muteKey);
    $('#ptt-key').classList.toggle('capturing', capturing === 'ptt');
    $('#mute-key').classList.toggle('capturing', capturing === 'mute');
    $('#ptt-mode').value = settings.pttMode;
    $('#kbd-mute').textContent = keyName(settings.muteKey);
    $('#kbd-ptt').textContent = keyName(settings.pttKey);
    $('#kbd-ptt-row').hidden = settings.pttMode !== 'ptt';
    $('#kbd-mute').closest('div').hidden = settings.pttMode === 'ptt';
  }
  $('#ptt-key').onclick = () => { capturing = capturing === 'ptt' ? null : 'ptt'; renderKeys(); };
  $('#mute-key').onclick = () => { capturing = capturing === 'mute' ? null : 'mute'; renderKeys(); };
  document.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.code !== 'Escape') {
      if (RESERVED.includes(e.code)) toast(`${keyName(e.code)} já é usada por outro atalho. Escolha outra tecla.`);
      else if ((capturing === 'ptt' && e.code === settings.muteKey) || (capturing === 'mute' && e.code === settings.pttKey)) toast('Use teclas diferentes para mutar e para apertar para falar.');
      else { settings[capturing === 'ptt' ? 'pttKey' : 'muteKey'] = e.code; saveSettings(); }
    }
    capturing = null;
    renderKeys();
  }, true);

  /* ---------------- apertar para falar ---------------- */
  let pttHeld = false;
  function setTalking(on) {
    if (settings.pttMode !== 'ptt' || !state.micTrack || pttHeld === on) return;
    pttHeld = on;
    state.micTrack.enabled = on;
    state.media.mic = on;
    if (state.inCall) emitMedia(); else updateControls();
    $('#btn-mic').classList.toggle('ptt-live', on);
    renderPttHint();
  }
  function renderPttHint() {
    const hint = $('#ptt-hint');
    hint.hidden = !(state.inCall && settings.pttMode === 'ptt');
    hint.classList.toggle('live', pttHeld);
    hint.textContent = pttHeld ? 'Falando…' : `Segure ${keyName(settings.pttKey)} para falar`;
  }
  document.addEventListener('keydown', (e) => {
    if (!state.inCall || capturing || e.repeat || typing(e) || !isPttKey(e)) return;
    e.preventDefault();
    setTalking(true);
  });
  document.addEventListener('keyup', (e) => { if (settings.pttMode === 'ptt' && e.code === settings.pttKey) setTalking(false); });
  window.addEventListener('blur', () => setTalking(false)); // trocou de janela segurando a tecla: solta
  // no celular (ou com o mouse): segurar o botão do microfone
  const micBtn = $('#btn-mic');
  let pointerTalkAt = 0;
  micBtn.addEventListener('pointerdown', (e) => { if (settings.pttMode === 'ptt' && state.inCall && state.micTrack) { e.preventDefault(); micBtn.setPointerCapture(e.pointerId); pointerTalkAt = performance.now(); setTalking(true); } });
  ['pointerup', 'pointercancel'].forEach((ev) => micBtn.addEventListener(ev, () => setTalking(false)));
  function pttBlocksToggle() {
    if (settings.pttMode !== 'ptt') return false;
    if (!state.micTrack) return false; // sem microfone ainda: deixa ligar
    if (performance.now() - pointerTalkAt < 3000) return true; // foi o clique de soltar o botão
    toastOnce(`Modo apertar para falar: segure ${keyName(settings.pttKey)} ou o botão do microfone.`);
    return true;
  }
  $('#ptt-mode').onchange = (e) => {
    settings.pttMode = e.target.value;
    saveSettings();
    if (state.micTrack) {
      pttHeld = false;
      state.micTrack.enabled = settings.pttMode !== 'ptt'; // apertar para falar começa mudo; aberto volta ligado
      state.media.mic = state.micTrack.enabled;
      if (state.inCall) emitMedia(); else updateControls();
    }
    renderKeys();
    renderPttHint();
    toast(settings.pttMode === 'ptt' ? `Apertar para falar ligado: segure ${keyName(settings.pttKey)} para falar.` : 'Microfone aberto: ligue e desligue no botão.');
  };
  renderKeys();
  // a dica aparece ao entrar na chamada
  new MutationObserver(renderPttHint).observe($('#call'), { attributes: true, attributeFilter: ['hidden'] });

  /* ---------------- janela flutuante (Document PiP) ---------------- */
  const fl = { win: null, timer: null };
  const canFloat = 'documentPictureInPicture' in window;
  $('#btn-float').hidden = !canFloat;
  $('#btn-float').title = 'Abrir as câmeras numa janela flutuante, por cima de qualquer janela';
  const FLOAT_CSS = `
    *{box-sizing:border-box} html,body{margin:0;height:100%;background:#0f1030;color:#f6eedc;font:13px "Instrument Sans",system-ui,sans-serif;overflow:hidden}
    .wrap{display:flex;flex-direction:column;height:100%}
    .grid{flex:1;display:grid;gap:6px;padding:6px;grid-template-columns:repeat(var(--c,2),1fr);grid-auto-rows:1fr;min-height:0}
    .t{position:relative;border-radius:12px;overflow:hidden;background:#20224d;display:grid;place-items:center;min-height:0}
    .t video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000}
    .t.mirror video{transform:scaleX(-1)} .t.nov video{visibility:hidden}
    .t .av{display:none;width:44%;max-width:72px;aspect-ratio:1;border-radius:50%;background:var(--pc);color:#16173a;place-items:center;font-weight:800;font-size:22px;overflow:hidden}
    .t .av img{width:100%;height:100%;object-fit:cover}
    .t.nov .av{display:grid}
    .t::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 0 var(--pc);transition:box-shadow .12s;pointer-events:none}
    .t.sp::after{box-shadow:inset 0 0 0 3px var(--pc)} .t.sp .av{box-shadow:0 0 0 4px var(--pc)}
    .n{position:absolute;left:6px;bottom:6px;background:rgba(15,16,48,.8);padding:2px 8px;border-radius:7px;font-size:12px;max-width:calc(100% - 12px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .n.off::after{content:" 🔇"}
    .bar{display:flex;justify-content:center;gap:8px;padding:6px}
    .bar button{border:0;border-radius:20px;padding:7px 14px;background:#2b2e60;color:#f6eedc;font:inherit;font-weight:600;cursor:pointer}
    .bar button.off{background:#9b2443} .bar button:hover{filter:brightness(1.15)}`;
  async function openFloat() {
    if (fl.win) { fl.win.close(); return; }
    try {
      fl.win = await documentPictureInPicture.requestWindow({ width: 340, height: 280 });
    } catch { return toast('O navegador não deixou abrir a janela flutuante agora.'); }
    const d = fl.win.document;
    d.title = 'CineCall';
    const st = d.createElement('style');
    st.textContent = FLOAT_CSS;
    d.head.append(st);
    d.body.innerHTML = '<div class="wrap"><div class="grid"></div><div class="bar"><button data-a="mic"></button><button data-a="cam"></button></div></div>';
    d.querySelector('[data-a=mic]').onclick = () => toggleMic();
    d.querySelector('[data-a=cam]').onclick = () => toggleCam();
    fl.win.addEventListener('pagehide', () => { clearInterval(fl.timer); fl.win = null; $('#btn-float').classList.remove('on-accent'); });
    $('#btn-float').classList.add('on-accent');
    renderFloat();
    fl.timer = setInterval(renderFloat, 250);
  }
  function renderFloat() {
    if (!fl.win) return;
    const d = fl.win.document;
    const grid = d.querySelector('.grid');
    const people = [{ key: 'local', tile: state.localTile, person: personOf(state.myId), media: state.media }, ...[...state.peers.values()].map((p) => ({ key: p.pub || p.id, tile: p.tile, person: personOf(p.id), media: p.media || {} }))];
    grid.style.setProperty('--c', people.length <= 1 ? 1 : people.length <= 4 ? 2 : 3);
    const seen = new Set();
    for (const it of people) {
      seen.add(it.key);
      let t = grid.querySelector(`[data-k="${CSS.escape(it.key)}"]`);
      if (!t) {
        t = d.createElement('div');
        t.className = 't';
        t.dataset.k = it.key;
        t.innerHTML = '<video autoplay playsinline muted></video><div class="av"></div><div class="n"></div>';
        grid.append(t);
      }
      const src = it.tile?.querySelector('video')?.srcObject || null;
      const v = t.querySelector('video');
      if (v.srcObject !== src) { v.srcObject = src; v.play().catch(() => {}); }
      t.classList.toggle('nov', !it.media.cam && !it.media.sharing);
      t.classList.toggle('mirror', it.key === 'local' && state.shareKind !== 'screen');
      t.classList.toggle('sp', !!it.tile?.classList.contains('speaking'));
      t.style.setProperty('--pc', accentOf(it.person));
      const av = t.querySelector('.av');
      const want = it.tile?.querySelector('.avatar img')?.src || '';
      if (av.dataset.u !== want) {
        av.dataset.u = want;
        av.textContent = '';
        if (want) { const img = d.createElement('img'); img.src = want; av.append(img); } else av.textContent = initials(it.person?.name || '?');
      }
      const n = t.querySelector('.n');
      n.textContent = it.key === 'local' ? 'Você' : it.person?.name || '';
      n.classList.toggle('off', !it.media.mic);
    }
    grid.querySelectorAll('.t').forEach((t) => { if (!seen.has(t.dataset.k)) t.remove(); });
    const mb = d.querySelector('[data-a=mic]');
    mb.textContent = state.media.mic ? 'Microfone' : 'Mudo';
    mb.classList.toggle('off', !state.media.mic);
    const cb = d.querySelector('[data-a=cam]');
    cb.textContent = state.media.cam ? 'Câmera' : 'Sem câmera';
    cb.classList.toggle('off', !state.media.cam);
  }
  $('#btn-float').onclick = openFloat;
  window.addEventListener('pagehide', () => fl.win?.close());

  return { wrapMic, isMuteKey, isPttKey, pttBlocksToggle, keyName, openFloat, _ns: ns };
})();
