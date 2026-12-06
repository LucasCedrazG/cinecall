'use strict';
/* CineCall — perfil vivo, card de perfil e chat multimídia
 * - Perfil (nome, bio, foto/banner, cor, moldura, selos, status) fica salvo neste navegador
 * - Fotos e figurinhas ficam no IndexedDB (aguenta GIFs maiores que o localStorage)
 * - Imagens são comprimidas aqui antes de enviar; áudios são gravados em Opus
 * Depende de app.js (state, settings, $, toast, socket…), que carrega antes.
 */
window.Social = (() => {
  const MAX_IMG_BYTES = 400 * 1024;
  const BADGES = {
    cinefilo: ['🎬', 'Cinéfilo'], noturno: ['🌙', 'Modo noturno'], maratonista: ['📺', 'Maratonista'],
    pipoqueiro: ['🍿', 'Pipoqueiro'], critico: ['⭐', 'Crítico'], gamer: ['🎮', 'Gamer'],
  };
  const FRAMES = { none: 'Sem moldura', neon: 'Neon', pelicula: 'Película', dourada: 'Dourada', pixel: 'Pixel' };
  const ACCENTS = ['#f5c84c', '#ff7a59', '#ff5c8a', '#c084fc', '#60a5fa', '#34d399', '#c6f07a', '#f6eedc'];
  const STATUS_PRESETS = [['🍿', 'Pegando pipoca'], ['🛋️', 'Já volto'], ['🎬', 'Pronto pro filme'], ['😴', 'Quase dormindo'], ['🎧', 'Só ouvindo']];
  const QUICK = ['👍', '😂', '❤️', '😮', '😢', '🔥', '👏', '🍿'];
  const MORE = ['😍', '🤣', '😱', '🤔', '😭', '🙏', '💀', '🥲', '😎', '🤯', '🫠', '👀', '💯', '✨', '🎉', '🍕', '🎬', '⭐', '💔', '😴'];

  const asset = (id) => (id ? `/api/server/asset/${encodeURIComponent(state.room)}/${encodeURIComponent(id)}` : '');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const icon = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'i'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + name); s.append(u); return s; };
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const emit = (ev, data) => new Promise((resolve) => {
    if (!state.socket?.connected) return resolve({ error: 'Sem conexão com o servidor agora.' });
    const t = setTimeout(() => resolve({ error: 'O servidor demorou para responder. Tente de novo.' }), 25000);
    state.socket.emit(ev, data, (res) => { clearTimeout(t); resolve(res || {}); });
  });

  /* ---------------- armazenamento local (IndexedDB) ---------------- */
  const idb = (() => {
    let dbp = null;
    const open = () => (dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open('cinecall', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const run = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const tx = db.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => res(req?.result);
        tx.onerror = () => rej(tx.error);
      });
    };
    return {
      get: (k) => run('readonly', (s) => s.get(k)).catch(() => undefined),
      set: (k, v) => run('readwrite', (s) => s.put(v, k)).catch(() => { toast('O navegador não deixou salvar (modo anônimo ou sem espaço).'); }),
      del: (k) => run('readwrite', (s) => s.delete(k)).catch(() => {}),
    };
  })();

  /* ---------------- meu perfil ---------------- */
  function loadProf() {
    const d = { bio: '', accent: null, frame: 'none', badges: [], status: { emoji: '', text: '' } };
    try { return { ...d, ...JSON.parse(localStorage.getItem('cinecall-profile') || '{}') }; } catch { return d; }
  }
  let prof = loadProf();
  const imgs = { avatar: null, banner: null };     // Blob
  const urls = { avatar: '', banner: '' };         // object URL para mostrar sem baixar
  const uploaded = { room: '', avatar: null, banner: null, avatarBlob: null, bannerBlob: null };
  function setImg(kind, blob) {
    if (urls[kind]) URL.revokeObjectURL(urls[kind]);
    imgs[kind] = blob || null;
    urls[kind] = blob ? URL.createObjectURL(blob) : '';
  }
  const ready = (async () => {
    setImg('avatar', await idb.get('avatar'));
    setImg('banner', await idb.get('banner'));
    refreshMine();
  })();

  function myProfile() {
    const same = uploaded.room === state.room;
    return { ...prof, avatarId: same ? uploaded.avatar : null, bannerId: same ? uploaded.banner : null };
  }
  function profilePayload() {
    const p = myProfile();
    return { bio: p.bio, accent: p.accent, frame: p.frame, badges: p.badges, status: p.status, avatarId: p.avatarId, bannerId: p.bannerId };
  }

  // Envia foto e banner para a sala (uma vez por sala) e avisa os outros
  let syncing = null;
  async function syncProfile() {
    if (!state.inCall || !state.socket) return;
    if (syncing) return syncing;
    syncing = (async () => {
      await ready;
      if (uploaded.room !== state.room) Object.assign(uploaded, { room: state.room, avatar: null, banner: null, avatarBlob: null, bannerBlob: null });
      for (const kind of ['avatar', 'banner']) {
        const blob = imgs[kind];
        if (!blob) { uploaded[kind] = null; uploaded[kind + 'Blob'] = null; continue; }
        if (uploaded[kind] && uploaded[kind + 'Blob'] === blob) continue;
        const res = await uploadBlob(kind, blob);
        if (res.error) { toast(`Não foi possível enviar ${kind === 'avatar' ? 'a foto' : 'o banner'}: ${res.error}`, 5000); continue; }
        uploaded[kind] = res.id;
        uploaded[kind + 'Blob'] = blob;
      }
      state.socket?.emit('profile', { name: state.name, profile: profilePayload() });
    })();
    try { await syncing; } finally { syncing = null; }
  }

  async function uploadBlob(kind, blob, meta = {}) {
    const data = await blob.arrayBuffer();
    return emit('asset-up', { kind, data, w: meta.w || 0, h: meta.h || 0 });
  }

  /* ---------------- pessoas (inclui quem já saiu, para o chat) ---------------- */
  function rememberPerson(p) {
    if (!p?.pub) return;
    state.people.set(p.pub, { ...(state.people.get(p.pub) || {}), ...p, gone: false });
  }
  function personGone(pub) {
    const p = state.people.get(pub);
    if (p) p.gone = true;
  }
  function personByPub(pub) {
    if (pub && pub === state.pub) return personOf(state.myId);
    for (const p of state.peers.values()) if (p.pub === pub) return personOf(p.id);
    const known = state.people.get(pub);
    return known ? { ...known, id: null } : null;
  }

  /* ---------------- avatar, selos e status ---------------- */
  function avatarUrl(person) {
    if (!person) return '';
    if (person.me) return urls.avatar;
    return person.profile?.avatarId ? asset(person.profile.avatarId) : '';
  }
  function bannerUrl(person) {
    if (!person) return '';
    if (person.me) return urls.banner;
    return person.profile?.bannerId ? asset(person.profile.bannerId) : '';
  }
  // Preenche um elemento de avatar com a foto (ou as iniciais) e a moldura
  function fillAvatar(box, person) {
    if (!box) return;
    const url = avatarUrl(person);
    const cur = box.querySelector('img');
    if (url) {
      if (!cur || cur.getAttribute('src') !== url) {
        box.textContent = '';
        const img = el('img');
        img.alt = '';
        img.decoding = 'async';
        img.src = url;
        img.onerror = () => { img.remove(); box.textContent = initials(person.name || '?'); box.classList.remove('has-img'); };
        box.append(img);
      }
      box.classList.add('has-img');
    } else {
      box.classList.remove('has-img');
      box.textContent = initials(person?.name || '?');
    }
    box.dataset.frame = person?.profile?.frame || 'none';
    box.style.setProperty('--pc', accentOf(person));
  }
  function makeAvatar(person, cls = '') {
    const box = el('span', 'av ' + cls);
    fillAvatar(box, person);
    return box;
  }
  const isHost = (person) => !!person && person.id && person.id === state.owner;
  function badgeRow(person, compact = false) {
    const row = el('span', 'badge-row' + (compact ? ' compact' : ''));
    const list = [];
    if (isHost(person)) list.push(['👑', 'Host da Sala', 'host']);
    for (const b of person?.profile?.badges || []) if (BADGES[b]) list.push([...BADGES[b], b]);
    for (const [emoji, label, key] of list) {
      const chip = el('span', 'pbadge b-' + key);
      chip.title = label;
      chip.append(el('span', 'pb-e', emoji));
      if (!compact) chip.append(el('span', 'pb-l', label));
      row.append(chip);
    }
    return row;
  }
  // Linha de status: a escrita pela pessoa ou, sem ela, o que a extensão detectou
  function statusLine(person) {
    const st = person?.profile?.status || {};
    const w = person?.presence?.watching;
    if (st.text || st.emoji) return { emoji: st.emoji || '', text: st.text || '', full: [st.emoji, st.text].filter(Boolean).join(' ') };
    if (w) return { emoji: '📺', text: `Assistindo ${w.title}`, full: `📺 Assistindo ${w.title}${w.service ? ' na ' + w.service : ''}` };
    return { emoji: '', text: '', full: '' };
  }

  // Atualiza tudo que mostra o meu perfil
  function refreshMine() {
    if (typeof updatePreview === 'function') updatePreview();
    const me = { name: state.name || $('#name').value || '?', profile: prof, me: true };
    fillAvatar($('#profile-chip-av'), me);
    fillAvatar($('#settings-profile-av'), me);
    const st = statusLine(me);
    $('#profile-chip-sub').textContent = st.full || (prof.bio ? prof.bio.slice(0, 48) : 'Foto, banner, cor, selos e status');
    if (state.inCall) {
      renderTileState(state.localTile, 'Você', state.media);
      renderPeople();
      refreshPerson(state.pub);
    }
  }
  // Atualiza nome/avatar/cor de uma pessoa no chat e no card aberto
  function refreshPerson(pub) {
    if (!pub) return;
    const person = personByPub(pub);
    if (!person) return;
    document.querySelectorAll(`#messages li.msg[data-pub="${CSS.escape(pub)}"]`).forEach((li) => {
      const av = li.querySelector('.m-av .av');
      if (av) fillAvatar(av, person);
      const nm = li.querySelector('.m-name');
      if (nm) { nm.textContent = pub === state.pub ? 'Você' : person.name; nm.style.color = accentOf(person); }
      const br = li.querySelector('.m-head .badge-row');
      if (br) br.replaceWith(badgeRow(person, true));
    });
    if (card.pub === pub && !$('#card-pop').hidden) openCardFor(person, card.anchor);
  }

  /* ---------------- imagens: comprimir no navegador ---------------- */
  async function decode(file) {
    try { return await createImageBitmap(file); } catch {}
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('imagem'));
      img.src = URL.createObjectURL(file);
    });
  }
  const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));
  // crop: null (só reduz), 'square' (foto) ou 'banner' (3:1)
  async function processImage(file, { crop = null, max = 1600, gifMax = 2 * 1024 * 1024, maxBytes = MAX_IMG_BYTES } = {}) {
    const bmp = await decode(file);
    const W = bmp.width, H = bmp.height;
    if (!W || !H) throw new Error('imagem');
    if (file.type === 'image/gif' && file.size <= gifMax) return { blob: file, w: W, h: H, gif: true };
    let sx = 0, sy = 0, sw = W, sh = H, ow, oh;
    if (crop === 'square') { const s = Math.min(W, H); sx = (W - s) / 2; sy = (H - s) / 2; sw = sh = s; ow = oh = Math.min(256, s); }
    else if (crop === 'banner') {
      const ratio = 3;
      if (W / H > ratio) { sw = H * ratio; sx = (W - sw) / 2; } else { sh = W / ratio; sy = (H - sh) / 2; }
      ow = Math.min(960, sw); oh = Math.round(ow / ratio);
    } else { const k = Math.min(1, max / Math.max(W, H)); ow = Math.round(W * k); oh = Math.round(H * k); }
    let scale = 1;
    for (let attempt = 0; attempt < 6; attempt++) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(ow * scale));
      c.height = Math.max(1, Math.round(oh * scale));
      const g = c.getContext('2d');
      g.drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
      for (const q of [0.82, 0.7, 0.58]) {
        let blob = await toBlob(c, 'image/webp', q);
        if (!blob || blob.type !== 'image/webp') { // Safari não gera WebP: usa JPEG com fundo escuro
          const c2 = document.createElement('canvas');
          c2.width = c.width; c2.height = c.height;
          const g2 = c2.getContext('2d');
          g2.fillStyle = '#20224d';
          g2.fillRect(0, 0, c2.width, c2.height);
          g2.drawImage(c, 0, 0);
          blob = await toBlob(c2, 'image/jpeg', q + 0.05);
        }
        if (blob && blob.size <= maxBytes) return { blob, w: c.width, h: c.height, gif: false, flattenedGif: file.type === 'image/gif' };
      }
      scale *= 0.75;
    }
    throw new Error('grande');
  }

  /* ---------------- editor de perfil ---------------- */
  const draft = { prof: null, avatar: undefined, banner: undefined, urls: {} };
  function openEditor() {
    closeCard();
    draft.prof = JSON.parse(JSON.stringify(prof));
    draft.avatar = undefined; // undefined = sem mudança; null = removido
    draft.banner = undefined;
    for (const u of Object.values(draft.urls)) URL.revokeObjectURL(u);
    draft.urls = {};
    $('#pf-name').value = state.inCall ? state.name : $('#name').value;
    $('#pf-bio').value = draft.prof.bio;
    $('#pf-status-emoji').value = draft.prof.status.emoji;
    $('#pf-status-text').value = draft.prof.status.text;
    renderEditor();
    $('#profile-modal').hidden = false;
    setTimeout(() => $('#pf-name').focus(), 30);
  }
  function draftImgUrl(kind) {
    if (draft[kind] === null) return '';
    if (draft[kind]) return draft.urls[kind];
    return urls[kind];
  }
  function renderEditor() {
    const d = draft.prof;
    // cores
    const sw = $('#pf-accents');
    sw.innerHTML = '';
    for (const c of ACCENTS) {
      const b = el('button', 'swatch' + (d.accent === c ? ' on' : ''));
      b.type = 'button';
      b.style.background = c;
      b.title = c;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(d.accent === c));
      b.onclick = () => { d.accent = c; renderEditor(); };
      sw.append(b);
    }
    const auto = el('button', 'swatch auto' + (!d.accent ? ' on' : ''), 'Auto');
    auto.type = 'button';
    auto.title = 'Cor automática pelo nome';
    auto.onclick = () => { d.accent = null; renderEditor(); };
    const custom = el('label', 'swatch custom' + (d.accent && !ACCENTS.includes(d.accent) ? ' on' : ''));
    custom.title = 'Escolher outra cor';
    const ci = el('input');
    ci.type = 'color';
    ci.value = d.accent || '#f5c84c';
    ci.oninput = () => { d.accent = ci.value.toLowerCase(); updatePreviewCard(); };
    ci.onchange = () => renderEditor();
    custom.append(ci, el('span', '', '+'));
    sw.append(auto, custom);
    // molduras
    const fr = $('#pf-frames');
    fr.innerHTML = '';
    for (const [key, label] of Object.entries(FRAMES)) {
      const b = el('button', 'chip' + (d.frame === key ? ' on' : ''), label);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(d.frame === key));
      b.onclick = () => { d.frame = key; renderEditor(); };
      fr.append(b);
    }
    // selos
    const bd = $('#pf-badges');
    bd.innerHTML = '';
    for (const [key, [emoji, label]] of Object.entries(BADGES)) {
      const on = d.badges.includes(key);
      const b = el('button', 'chip' + (on ? ' on' : ''), `${emoji} ${label}`);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(on));
      b.onclick = () => {
        if (on) d.badges = d.badges.filter((x) => x !== key);
        else if (d.badges.length >= 3) return toast('No máximo 3 selos. Tire um para escolher outro.');
        else d.badges.push(key);
        renderEditor();
      };
      bd.append(b);
    }
    // status prontos
    const sp = $('#pf-status-presets');
    sp.innerHTML = '';
    for (const [emoji, text] of STATUS_PRESETS) {
      const b = el('button', 'chip', `${emoji} ${text}`);
      b.type = 'button';
      b.onclick = () => { $('#pf-status-emoji').value = emoji; $('#pf-status-text').value = text; readEditorText(); };
      sp.append(b);
    }
    if (d.status.emoji || d.status.text) {
      const clr = el('button', 'chip ghost', 'Limpar status');
      clr.type = 'button';
      clr.onclick = () => { $('#pf-status-emoji').value = ''; $('#pf-status-text').value = ''; readEditorText(); renderEditor(); };
      sp.append(clr);
    }
    $('#pf-avatar-rm').hidden = !draftImgUrl('avatar');
    $('#pf-banner-rm').hidden = !draftImgUrl('banner');
    $('#pf-bio-count').textContent = $('#pf-bio').value.length;
    updatePreviewCard();
  }
  function readEditorText() {
    const d = draft.prof;
    d.bio = $('#pf-bio').value.slice(0, 160);
    d.status = { emoji: [...$('#pf-status-emoji').value.trim()].slice(0, 4).join(''), text: $('#pf-status-text').value.trim().slice(0, 60) };
    $('#pf-bio-count').textContent = $('#pf-bio').value.length;
    updatePreviewCard();
  }
  function previewPerson() {
    return {
      id: state.inCall ? state.myId : null, name: $('#pf-name').value.trim() || 'Você', profile: draft.prof, me: true,
      _avatar: draftImgUrl('avatar'), _banner: draftImgUrl('banner'),
    };
  }
  function updatePreviewCard() {
    const box = $('#pf-preview');
    box.innerHTML = '';
    box.append(buildCard(previewPerson(), { preview: true }));
  }
  ['#pf-bio', '#pf-status-emoji', '#pf-status-text', '#pf-name'].forEach((s) => $(s).addEventListener('input', readEditorText));
  async function pickImage(kind, file) {
    if (!file) return;
    try {
      const out = await processImage(file, kind === 'avatar'
        ? { crop: 'square', gifMax: 1024 * 1024, maxBytes: 200 * 1024 }
        : { crop: 'banner', gifMax: 2 * 1024 * 1024, maxBytes: 400 * 1024 });
      if (out.flattenedGif) toast(`O GIF passou de ${kind === 'avatar' ? '1' : '2'} MB, então virou imagem parada.`, 5000);
      draft[kind] = out.blob;
      if (draft.urls[kind]) URL.revokeObjectURL(draft.urls[kind]);
      draft.urls[kind] = URL.createObjectURL(out.blob);
      renderEditor();
    } catch { toast('Não foi possível abrir essa imagem.'); }
  }
  $('#pf-avatar').onchange = (e) => { pickImage('avatar', e.target.files[0]); e.target.value = ''; };
  $('#pf-banner').onchange = (e) => { pickImage('banner', e.target.files[0]); e.target.value = ''; };
  $('#pf-avatar-rm').onclick = () => { draft.avatar = null; renderEditor(); };
  $('#pf-banner-rm').onclick = () => { draft.banner = null; renderEditor(); };
  const closeEditor = () => { $('#profile-modal').hidden = true; };
  $('#profile-close').onclick = $('#profile-cancel').onclick = closeEditor;
  $('#profile-modal').addEventListener('pointerdown', (e) => { if (e.target.id === 'profile-modal') closeEditor(); });
  $('#profile-save').onclick = async () => {
    readEditorText();
    const name = $('#pf-name').value.trim().slice(0, 30);
    if (!name) { toast('Escreva um nome.'); return $('#pf-name').focus(); }
    prof = draft.prof;
    try { localStorage.setItem('cinecall-profile', JSON.stringify(prof)); } catch {}
    for (const kind of ['avatar', 'banner']) {
      if (draft[kind] === undefined) continue;
      setImg(kind, draft[kind]);
      if (draft[kind]) await idb.set(kind, draft[kind]); else await idb.del(kind);
    }
    $('#name').value = name;
    store('cinecall-name', name);
    if (state.inCall) state.name = name;
    closeEditor();
    refreshMine();
    if (state.inCall) { await syncProfile(); refreshMine(); }
    toast('Perfil salvo.');
  };
  $('#open-profile').onclick = openEditor;
  $('#settings-profile').onclick = () => { $('#settings-modal').hidden = true; openEditor(); };
  $('#name').addEventListener('input', () => refreshMine());

  /* ---------------- card de perfil ---------------- */
  const card = { pub: null, id: null, anchor: null };
  function buildCard(person, { preview = false } = {}) {
    const box = el('div', 'pcard');
    box.style.setProperty('--pc', accentOf(person));
    const banner = el('div', 'pc-banner');
    const burl = preview ? person._banner : bannerUrl(person);
    if (burl) { const img = el('img'); img.src = burl; img.alt = ''; banner.append(img); }
    box.append(banner);
    const av = el('span', 'av pc-av');
    if (preview) {
      if (person._avatar) { const img = el('img'); img.src = person._avatar; img.alt = ''; av.append(img); av.classList.add('has-img'); }
      else av.textContent = initials(person.name);
      av.dataset.frame = person.profile?.frame || 'none';
      av.style.setProperty('--pc', accentOf(person));
    } else fillAvatar(av, person);
    box.append(av);
    const body = el('div', 'pc-body');
    const nm = el('h3', 'pc-name', person.name);
    body.append(nm, badgeRow(person));
    const st = statusLine({ ...person, presence: preview ? null : person.presence });
    const custom = person.profile?.status;
    if (custom?.text || custom?.emoji) body.append(el('p', 'pc-status', [custom.emoji, custom.text].filter(Boolean).join(' ')));
    const w = person.presence?.watching;
    if (w && !preview) body.append(el('p', 'pc-watch', `📺 Assistindo ${w.title}${w.service ? ' na ' + w.service : ''}`));
    else if (!st.full && preview) body.append(el('p', 'pc-status muted-line', 'Sem status'));
    if (person.profile?.bio) body.append(el('p', 'pc-bio', person.profile.bio));
    box.append(body);
    return box;
  }

  function openCard(id, anchor) {
    const person = personOf(id === 'local' ? state.myId : id);
    if (person) openCardFor(person, anchor);
  }
  function openCardByPub(pub, anchor) {
    const person = personByPub(pub);
    if (person) openCardFor(person, anchor);
  }
  function openCardFor(person, anchor) {
    const pop = $('#card-pop');
    card.pub = person.pub;
    card.id = person.id;
    card.anchor = anchor;
    pop.innerHTML = '';
    const c = buildCard(person);
    pop.append(c);
    const body = c.querySelector('.pc-body');
    const peer = person.id && !person.me ? state.peers.get(person.id) : null;
    if (peer) {
      const since = el('p', 'pc-since', `Na sala desde ${fmtTime(peer.joinedAt || Date.now())}`);
      body.append(since);
      const ctr = el('div', 'pc-controls');
      const slider = (label, kind) => {
        const wrap = el('label', 'pc-slider');
        const top = el('span', 'pc-sl-top');
        const val = el('b', '', Math.round(peer.vol[kind] * 100) + '%');
        top.append(el('span', '', label), val);
        const r = el('input');
        r.type = 'range'; r.min = 0; r.max = 100; r.value = Math.round(peer.vol[kind] * 100);
        r.oninput = () => {
          const v = r.value / 100;
          if (kind === 'voice') peer.localMuted = v === 0;
          setPeerVolume(peer.id, kind, v);
          const tr = peer.tile.querySelector(`.vol-pop input[data-kind="${kind}"]`);
          if (tr) tr.value = r.value;
          val.textContent = r.value + '%';
          muteBtn.textContent = peer.localMuted ? 'Ouvir de novo' : 'Silenciar para mim';
        };
        wrap.append(top, r);
        return wrap;
      };
      ctr.append(slider('Volume da voz', 'voice'));
      if (peer.media?.sharing) ctr.append(slider('Áudio da tela', 'screen'));
      const row = el('div', 'pc-actions');
      const btn = (label, fn, cls = '') => { const b = el('button', 'text-btn small-btn ' + cls, label); b.type = 'button'; b.onclick = fn; row.append(b); return b; };
      const muteBtn = btn(peer.localMuted ? 'Ouvir de novo' : 'Silenciar para mim', () => {
        if (peer.localMuted) { peer.localMuted = false; setPeerVolume(peer.id, 'voice', peer.volBeforeMute || 1); }
        else { peer.volBeforeMute = peer.vol.voice || 1; peer.localMuted = true; setPeerVolume(peer.id, 'voice', 0); }
        const tr = peer.tile.querySelector('.vol-pop input[data-kind="voice"]');
        if (tr) tr.value = Math.round(peer.vol.voice * 100);
        openCardFor(personOf(peer.id), anchor);
      });
      const pinned = state.pinnedPub === peer.pub;
      btn(pinned ? 'Desafixar câmera' : 'Fixar câmera', () => { state.pinnedPub = pinned ? null : peer.pub; layout(); closeCard(); });
      btn('Mencionar', () => mention(person.name));
      if (isOwner()) {
        if (peer.media?.mic) btn('Silenciar para todos', () => { admin('mute', peer.id); closeCard(); });
        btn('Remover', () => { if (confirmAction(`Remover ${person.name} da sala? A pessoa não conseguirá voltar enquanto a sala estiver aberta.`)) { admin('kick', peer.id); closeCard(); } }, 'danger-text');
      }
      ctr.append(row);
      body.append(ctr);
    } else if (person.me) {
      const row = el('div', 'pc-actions');
      const b = el('button', 'primary small-btn');
      b.type = 'button';
      b.append(icon('edit'), document.createTextNode(' Editar perfil'));
      b.onclick = openEditor;
      row.append(b);
      body.append(row);
    } else if (person.gone) body.append(el('p', 'pc-since', 'Já saiu da sala'));
    pop.hidden = false;
    placePop(pop, anchor);
  }
  function placePop(pop, anchor) {
    pop.classList.remove('sheet');
    if (window.matchMedia('(max-width: 760px)').matches || !anchor) { pop.classList.add('sheet'); pop.style.left = pop.style.top = ''; return; }
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    let left = r.right + 10;
    if (left + w > innerWidth - 10) left = r.left - w - 10;
    if (left < 10) left = Math.min(innerWidth - w - 10, Math.max(10, r.left));
    let top = Math.min(innerHeight - h - 10, Math.max(10, r.top - 20));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }
  function closeCard() { $('#card-pop').hidden = true; card.pub = null; }
  function mention(name) {
    closeCard();
    document.body.classList.add('panel-open');
    showTab('chat');
    const inp = $('#chat-input');
    inp.value = (inp.value ? inp.value.trimEnd() + ' ' : '') + '@' + name.replace(/\s+/g, '') + ' ';
    inp.focus();
  }
  document.addEventListener('pointerdown', (e) => {
    if (!$('#card-pop').hidden && !e.target.closest('#card-pop, .label, .avatar, .p-main, .m-av, .m-name')) closeCard();
    if (!$('#react-pop').hidden && !e.target.closest('#react-pop, .m-react-btn, .r-add')) $('#react-pop').hidden = true;
    if (!e.target.closest('.attach-wrap')) { $('#attach-menu').hidden = true; $('#sticker-pop').hidden = true; }
  });

  /* ---------------- chat: estado e desenho ---------------- */
  const chat = { msgs: new Map(), replyTo: null };
  const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

  function onJoined(res) {
    if (!res.resumed) {
      chat.msgs.clear();
      $('#messages').innerHTML = '';
    }
    rememberPerson({ pub: state.pub, id: state.myId, name: state.name, profile: myProfile(), presence: null });
    const list = res.messages || [];
    if (!res.resumed && list.length) addSystemMessage('Mensagens de antes de você entrar');
    for (const m of list) upsert(m, { quiet: true });
    renderPinned();
    syncProfile();
  }
  function onMessage(m) {
    upsert(m);
    const fromMe = m.from.pub === state.pub;
    noteIncoming(fromMe);
    if (!fromMe) {
      for (const p of state.peers.values()) if (p.pub === m.from.pub) hideTyping(p.id);
      if (mentionsMe(m.text) && (document.hidden || !document.body.classList.contains('panel-open'))) toast(`${m.from.name} mencionou você no chat`);
    }
  }
  function onMessageUpdate(m) {
    if (!chat.msgs.has(m.id)) return;
    upsert(m, { quiet: true });
    renderPinned();
    if ($('#tab-media').classList.contains('active')) renderGallery();
  }
  function mentionsMe(text) {
    if (!text || !state.name) return false;
    const handle = '@' + state.name.replace(/\s+/g, '').toLowerCase();
    return text.toLowerCase().includes(handle);
  }

  function upsert(m, { quiet = false } = {}) {
    chat.msgs.set(m.id, m);
    const ul = $('#messages');
    const old = ul.querySelector(`li.msg[data-id="${CSS.escape(m.id)}"]`);
    const li = renderMsg(m);
    if (old) { li.classList.toggle('cont', old.classList.contains('cont')); old.replaceWith(li); return; }
    const prev = [...ul.children].reverse().find((x) => !x.classList.contains('pending'));
    const prevMsg = prev?.classList.contains('msg') ? chat.msgs.get(prev.dataset.id) : null;
    if (prevMsg && prevMsg.from.pub === m.from.pub && m.ts - prevMsg.ts < 5 * 60000 && !m.replyTo && !prevMsg.deleted) li.classList.add('cont');
    pushMessage(li);
    if (!quiet && m.from.pub === state.pub) ul.scrollTop = ul.scrollHeight;
  }

  function renderMsg(m) {
    const mine = m.from.pub === state.pub;
    const person = personByPub(m.from.pub) || { name: m.from.name, profile: { accent: m.from.accent } };
    const li = el('li', 'msg' + (mine ? ' mine' : '') + (m.pinned ? ' pinned' : '') + (m.deleted ? ' deleted' : '') + (mentionsMe(m.text) && !mine ? ' mention' : '') + (m.kind === 'sticker' ? ' is-sticker' : ''));
    li.dataset.id = m.id;
    li.dataset.pub = m.from.pub;
    const avBtn = el('button', 'm-av');
    avBtn.type = 'button';
    avBtn.title = 'Ver perfil';
    avBtn.append(makeAvatar(person));
    avBtn.onclick = () => openCardByPub(m.from.pub, avBtn);
    const main = el('div', 'm-main');
    const head = el('div', 'm-head');
    const nm = el('button', 'm-name', mine ? 'Você' : person.name);
    nm.type = 'button';
    nm.style.color = accentOf(person);
    nm.onclick = () => openCardByPub(m.from.pub, nm);
    const t = el('time', '', fmtTime(m.ts));
    t.dateTime = new Date(m.ts).toISOString();
    head.append(nm, badgeRow(person, true), t);
    if (m.pinned) { const pi = icon('pin'); pi.classList.add('m-pin'); pi.setAttribute('aria-label', 'Fixada'); head.append(pi); }
    main.append(head);
    if (m.replyTo) {
      const q = el('button', 'm-reply');
      q.type = 'button';
      q.append(icon('reply'), el('b', '', m.replyTo.name), el('span', '', m.replyTo.preview));
      q.onclick = () => jumpTo(m.replyTo.id);
      main.append(q);
    }
    const body = el('div', 'm-body');
    if (m.deleted) body.append(el('i', 'm-deleted', 'Mensagem apagada'));
    else if (m.kind === 'text') body.append(richText(m.text));
    else if (m.kind === 'image' || m.kind === 'sticker') {
      if (m.media?.gone) body.append(el('span', 'm-gone', 'A imagem expirou (a sala guarda até 40 MB de mídia).'));
      else {
        const b = el('button', m.kind === 'sticker' ? 'm-sticker' : 'm-img');
        b.type = 'button';
        b.title = 'Ampliar';
        const img = el('img');
        img.loading = 'lazy';
        img.alt = m.kind === 'sticker' ? 'Figurinha' : 'Imagem enviada por ' + m.from.name;
        img.src = asset(m.media.id);
        if (m.media.w && m.media.h) { img.width = m.media.w; img.height = m.media.h; b.style.setProperty('--ar', `${m.media.w} / ${m.media.h}`); }
        b.append(img);
        b.onclick = () => openLightbox(m.id);
        body.append(b);
        if (m.text) body.append(richText(m.text));
      }
    } else if (m.kind === 'voice') {
      body.append(m.media?.gone ? el('span', 'm-gone', 'O áudio expirou.') : voicePlayer(m));
    }
    main.append(body);
    if (m.embed && !m.deleted) main.append(embedCard(m.embed));
    const reacts = el('div', 'm-reacts');
    for (const [emoji, pubs] of Object.entries(m.reactions || {})) {
      const chip = el('button', 'r-chip' + (pubs.includes(state.pub) ? ' on' : ''));
      chip.type = 'button';
      chip.title = pubs.map((p) => (p === state.pub ? 'Você' : personByPub(p)?.name || 'Alguém')).join(', ');
      chip.append(el('span', '', emoji), el('b', '', String(pubs.length)));
      chip.onclick = () => react(m.id, emoji);
      reacts.append(chip);
    }
    if (reacts.children.length) {
      const add = el('button', 'r-chip r-add');
      add.type = 'button';
      add.title = 'Adicionar reação';
      add.append(icon('smile-plus'));
      add.onclick = () => openReactPicker(m.id, add);
      reacts.append(add);
      main.append(reacts);
    }
    li.append(avBtn, main);
    if (!m.deleted) li.append(tools(m, mine));
    // celular: tocar na mensagem mostra as ações
    li.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, audio')) return;
      document.querySelectorAll('#messages li.show-tools').forEach((x) => { if (x !== li) x.classList.remove('show-tools'); });
      li.classList.toggle('show-tools');
    });
    return li;
  }

  function tools(m, mine) {
    const bar = el('div', 'm-tools');
    const b = (name, title, fn, cls = '') => { const x = el('button', 'm-tool ' + cls); x.type = 'button'; x.title = title; x.setAttribute('aria-label', title); x.append(icon(name)); x.onclick = (e) => { e.stopPropagation(); fn(x); }; bar.append(x); };
    b('smile-plus', 'Reagir', (x) => openReactPicker(m.id, x), 'm-react-btn');
    b('reply', 'Responder', () => startReply(m.id));
    if ((m.kind === 'image' || m.kind === 'sticker') && !m.media?.gone) b('star', 'Guardar como figurinha', () => saveSticker(m.id));
    if (isOwner()) b('pin', m.pinned ? 'Desafixar' : 'Fixar no topo', () => state.socket?.emit('msg-pin', { id: m.id, on: !m.pinned }), m.pinned ? 'on' : '');
    if (mine || isOwner()) b('trash', 'Apagar', () => { if (confirmAction('Apagar essa mensagem para todo mundo?')) state.socket?.emit('msg-del', { id: m.id }); }, 'danger');
    return bar;
  }

  // Texto com links clicáveis e @menção destacada (sempre via textContent: nada de HTML vindo dos outros)
  function richText(text) {
    const span = el('span', 'm-text');
    const handle = state.name ? '@' + state.name.replace(/\s+/g, '').toLowerCase() : null;
    for (const part of String(text).split(URL_RE)) {
      if (!part) continue;
      if (/^https?:\/\//.test(part)) {
        const a = el('a', '', part);
        a.href = part;
        a.target = '_blank';
        a.rel = 'noopener noreferrer nofollow';
        span.append(a);
      } else {
        for (const bit of part.split(/(@[\p{L}\p{N}_.-]+)/u)) {
          if (!bit) continue;
          if (bit.startsWith('@')) span.append(el('span', 'm-at' + (handle && bit.toLowerCase() === handle ? ' me' : ''), bit));
          else span.append(document.createTextNode(bit));
        }
      }
    }
    return span;
  }

  function embedCard(e) {
    const box = el('div', 'm-embed e-' + e.type);
    const a = el('a', 'e-link');
    a.href = e.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer nofollow';
    if (e.image) {
      const im = el('img', 'e-img');
      im.loading = 'lazy';
      im.alt = '';
      im.referrerPolicy = 'no-referrer';
      im.src = e.image;
      im.onerror = () => im.remove();
      a.append(im);
    }
    const txt = el('span', 'e-text');
    txt.append(el('span', 'e-sub', e.sub || ''), el('span', 'e-title', e.title || e.url));
    if (e.desc) txt.append(el('span', 'e-desc', e.desc));
    a.append(txt);
    box.append(a);
    if (e.type === 'youtube' && e.videoId) {
      const row = el('div', 'e-actions');
      const now = el('button', 'primary small-btn', 'Exibir agora');
      now.type = 'button';
      now.onclick = () => {
        if (!canControl()) return toast('Só o dono da sala pode trocar o vídeo agora. Use "Pôr na fila".');
        state.socket?.emit('yt', { action: 'load', videoId: e.videoId });
      };
      const q = el('button', 'text-btn small-btn', 'Pôr na fila');
      q.type = 'button';
      q.onclick = () => { state.socket?.emit('queue-add', e.videoId); if (yt.shared) toast('Vídeo adicionado à fila.'); };
      row.append(now, q);
      box.append(row);
    }
    return box;
  }

  function jumpTo(id) {
    const li = $(`#messages li.msg[data-id="${CSS.escape(id)}"]`);
    if (!li) return toast('Essa mensagem não está mais no histórico.');
    document.body.classList.add('panel-open');
    showTab('chat');
    li.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    li.classList.remove('flash');
    void li.offsetWidth;
    li.classList.add('flash');
  }

  /* ---------------- reações ---------------- */
  function react(id, emoji) { state.socket?.emit('msg-react', { id, emoji }); }
  function openReactPicker(id, anchor) {
    const pop = $('#react-pop');
    pop.innerHTML = '';
    const mk = (emoji) => { const b = el('button', '', emoji); b.type = 'button'; b.onclick = () => { react(id, emoji); pop.hidden = true; }; return b; };
    const q = el('div', 'rp-quick');
    QUICK.forEach((e) => q.append(mk(e)));
    const more = el('div', 'rp-more');
    MORE.forEach((e) => more.append(mk(e)));
    pop.append(q, more);
    pop.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + 'px';
    pop.style.top = (r.top - h - 6 > 8 ? r.top - h - 6 : r.bottom + 6) + 'px';
  }

  /* ---------------- responder ---------------- */
  function startReply(id) {
    const m = chat.msgs.get(id);
    if (!m) return;
    chat.replyTo = id;
    $('#reply-text').textContent = '';
    $('#reply-text').append(el('b', '', m.from.pub === state.pub ? 'Você' : m.from.name), document.createTextNode(' ' + previewOf(m)));
    $('#reply-bar').hidden = false;
    $('#chat-input').focus();
  }
  function cancelReply() { chat.replyTo = null; $('#reply-bar').hidden = true; }
  $('#reply-cancel').onclick = cancelReply;
  function previewOf(m) {
    if (m.deleted) return 'Mensagem apagada';
    if (m.kind === 'image') return m.text ? '🖼️ ' + m.text.slice(0, 60) : '🖼️ Imagem';
    if (m.kind === 'sticker') return '⭐ Figurinha';
    if (m.kind === 'voice') return `🎙️ Áudio (${Math.round(m.media?.dur || 0)}s)`;
    return (m.text || '').slice(0, 80);
  }

  /* ---------------- enviar ---------------- */
  async function send(payload) {
    if (chat.replyTo) payload.replyTo = chat.replyTo;
    const res = await emit('msg', payload);
    if (res.error) { if (res.error !== 'rate') toast(res.error); return false; }
    cancelReply();
    return true;
  }
  $('#chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#chat-input').value.trim();
    if (!text) return;
    $('#chat-input').value = '';
    if (!(await send({ kind: 'text', text }))) $('#chat-input').value = text;
  });

  // Placeholder enquanto a mídia sobe
  function pendingItem(label) {
    const li = el('li', 'msg mine pending');
    const main = el('div', 'm-main');
    main.append(el('div', 'm-body', label));
    li.append(el('span', 'm-av'), main);
    pushMessage(li);
    $('#messages').scrollTop = $('#messages').scrollHeight;
    return li;
  }

  async function sendImages(files) {
    files = [...files].filter((f) => /^image\//.test(f.type)).slice(0, 4);
    if (!files.length) return toast('Escolha uma imagem (JPG, PNG, WebP ou GIF).');
    if (!state.inCall) return;
    let caption = $('#chat-input').value.trim();
    $('#chat-input').value = '';
    for (const f of files) {
      const ph = pendingItem('Enviando imagem…');
      try {
        const out = await processImage(f);
        if (out.flattenedGif) toast('O GIF passou de 2 MB, então foi enviado como imagem parada.', 5000);
        const up = await uploadBlob('image', out.blob, out);
        if (up.error) throw new Error(up.error);
        await send({ kind: 'image', mediaId: up.id, text: caption });
        caption = '';
      } catch (err) {
        toast(err.message === 'imagem' ? 'Não foi possível abrir essa imagem.' : err.message === 'grande' ? 'Essa imagem é grande demais.' : err.message || 'Não foi possível enviar a imagem.');
      } finally { ph.remove(); }
    }
  }
  $('#attach-btn').onclick = () => { $('#sticker-pop').hidden = true; $('#attach-menu').hidden = !$('#attach-menu').hidden; };
  $('#attach-image').onclick = () => { $('#attach-menu').hidden = true; $('#img-input').click(); };
  $('#attach-sticker').onclick = () => { $('#attach-menu').hidden = true; openStickers(); };
  $('#poll-new-btn').addEventListener('click', () => { $('#attach-menu').hidden = true; });
  $('#img-input').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; sendImages(f); };
  $('#chat-input').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => /^image\//.test(f.type));
    if (files.length) { e.preventDefault(); sendImages(files); }
  });
  // arrastar e soltar no painel do chat
  const tabChat = $('#tab-chat');
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  tabChat.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; $('#drop-hint').hidden = false; });
  tabChat.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-hint').hidden = true; } });
  tabChat.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  tabChat.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('#drop-hint').hidden = true;
    sendImages(e.dataTransfer.files);
  });

  /* ---------------- figurinhas ---------------- */
  async function getStickers() { return (await idb.get('stickers')) || []; }
  async function saveSticker(id) {
    const m = chat.msgs.get(id);
    if (!m?.media || m.media.gone) return;
    try {
      const list = await getStickers();
      if (list.some((s) => s.src === m.media.id)) return toast('Essa figurinha já está guardada.');
      const blob = await (await fetch(asset(m.media.id))).blob();
      const total = list.reduce((n, s) => n + s.blob.size, 0) + blob.size;
      if (list.length >= 30 || total > 10 * 1024 * 1024) return toast('Você já tem figurinhas demais. Apague alguma antes.');
      list.unshift({ id: crypto.randomUUID?.() || String(Date.now()), src: m.media.id, blob, w: m.media.w, h: m.media.h, ts: Date.now() });
      await idb.set('stickers', list);
      toast('Guardada nas suas figurinhas ⭐');
      if (!$('#sticker-pop').hidden) openStickers();
    } catch { toast('Não foi possível guardar essa figurinha.'); }
  }
  const stickerUrls = [];
  async function openStickers() {
    const grid = $('#sticker-grid');
    stickerUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    grid.innerHTML = '';
    const list = await getStickers();
    if (!list.length) grid.append(el('p', 'muted small sp-empty', 'Nenhuma figurinha ainda.'));
    for (const s of list) {
      const cell = el('div', 'st-cell');
      const b = el('button', 'st-send');
      b.type = 'button';
      b.title = 'Enviar figurinha';
      const img = el('img');
      const u = URL.createObjectURL(s.blob);
      stickerUrls.push(u);
      img.src = u;
      img.alt = 'Figurinha';
      b.append(img);
      b.onclick = async () => {
        $('#sticker-pop').hidden = true;
        const ph = pendingItem('Enviando figurinha…');
        try {
          const up = await uploadBlob('image', s.blob, s);
          if (up.error) throw new Error(up.error);
          await send({ kind: 'sticker', mediaId: up.id });
        } catch (err) { toast(err.message || 'Não foi possível enviar.'); } finally { ph.remove(); }
      };
      const rm = el('button', 'st-rm');
      rm.type = 'button';
      rm.title = 'Apagar figurinha';
      rm.append(icon('close'));
      rm.onclick = async () => { await idb.set('stickers', (await getStickers()).filter((x) => x.id !== s.id)); openStickers(); };
      cell.append(b, rm);
      grid.append(cell);
    }
    $('#sticker-pop').hidden = false;
  }

  /* ---------------- áudio curto (segurar para gravar) ---------------- */
  const rec = { on: false, mr: null, chunks: [], start: 0, timer: null, levels: [], stream: null, ownStream: false, cancel: false, an: null, src: null, sampler: null };
  function pickMime() {
    for (const t of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) if (window.MediaRecorder?.isTypeSupported?.(t)) return t;
    return '';
  }
  async function startRec() {
    if (rec.on || !state.inCall) return;
    if (!window.MediaRecorder) return toast('Seu navegador não grava áudio.');
    try {
      if (state.micTrack && state.micTrack.readyState === 'live') {
        const t = state.micTrack.clone();
        t.enabled = true; // grava mesmo se o microfone da chamada estiver mudo (ninguém da chamada ouve)
        rec.stream = new MediaStream([t]);
        rec.ownStream = false;
      } else {
        rec.stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(settings.micId) });
        rec.ownStream = true;
      }
    } catch { return toast('Sem acesso ao microfone para gravar.'); }
    const mime = pickMime();
    try { rec.mr = new MediaRecorder(rec.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32000 }); }
    catch { rec.stream.getTracks().forEach((t) => t.stop()); return toast('Não foi possível gravar áudio aqui.'); }
    rec.chunks = [];
    rec.levels = [];
    rec.cancel = false;
    rec.mr.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
    rec.mr.onstop = finishRec;
    rec.mr.start(250);
    rec.on = true;
    rec.start = performance.now();
    const ctx = audioCtx();
    if (ctx) {
      rec.src = ctx.createMediaStreamSource(rec.stream);
      rec.an = ctx.createAnalyser();
      rec.an.fftSize = 512;
      rec.src.connect(rec.an);
      const data = new Float32Array(rec.an.fftSize);
      rec.sampler = setInterval(() => {
        rec.an.getFloatTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += v * v;
        rec.levels.push(Math.sqrt(sum / data.length));
      }, 100);
    }
    $('#rec-btn').classList.add('recording');
    $('#rec-ui').hidden = false;
    $('#chat-input').classList.add('rec-hidden');
    $('#rec-time').textContent = '0:00';
    rec.timer = setInterval(() => {
      const s = (performance.now() - rec.start) / 1000;
      $('#rec-time').textContent = fmtDur(s);
      if (s >= 60) stopRec(false); // no máximo 1 minuto
    }, 200);
  }
  function stopRec(cancel) {
    if (!rec.on) return;
    rec.on = false;
    rec.cancel = cancel;
    clearInterval(rec.timer);
    clearInterval(rec.sampler);
    rec.src?.disconnect();
    try { rec.mr.stop(); } catch { finishRec(); }
    $('#rec-btn').classList.remove('recording', 'will-cancel');
    $('#rec-ui').hidden = true;
    $('#chat-input').classList.remove('rec-hidden');
  }
  async function finishRec() {
    rec.stream?.getTracks().forEach((t) => t.stop());
    const dur = (performance.now() - rec.start) / 1000;
    if (rec.cancel) return;
    if (dur < 0.8) return toast('Segure o botão do microfone enquanto fala.');
    const type = (rec.mr?.mimeType || 'audio/webm').split(';')[0];
    const blob = new Blob(rec.chunks, { type });
    // 48 barras para a forma de onda
    const L = rec.levels.length ? rec.levels : [0];
    const peak = Math.max(0.02, ...L);
    const wave = Array.from({ length: 48 }, (_, i) => {
      const a = Math.floor((i * L.length) / 48), b = Math.max(a + 1, Math.floor(((i + 1) * L.length) / 48));
      const slice = L.slice(a, b);
      return Math.round((Math.max(...slice) / peak) * 100) / 100;
    });
    const ph = pendingItem('Enviando áudio…');
    try {
      const up = await uploadBlob('voice', blob);
      if (up.error) throw new Error(up.error);
      await send({ kind: 'voice', mediaId: up.id, dur: Math.min(60, dur), wave });
    } catch (err) { toast(err.message || 'Não foi possível enviar o áudio.'); } finally { ph.remove(); }
  }
  const recBtn = $('#rec-btn');
  let recDownAt = 0;
  recBtn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    recBtn.setPointerCapture(e.pointerId);
    recDownAt = performance.now();
    startRec();
  });
  const outside = (e) => {
    const r = recBtn.getBoundingClientRect();
    return e.clientX < r.left - 70 || e.clientX > r.right + 70 || e.clientY < r.top - 70 || e.clientY > r.bottom + 70;
  };
  recBtn.addEventListener('pointermove', (e) => { if (rec.on) recBtn.classList.toggle('will-cancel', outside(e)); });
  recBtn.addEventListener('pointerup', (e) => {
    if (!rec.on) { if (performance.now() - recDownAt < 400) toast('Segure o botão do microfone enquanto fala.'); return; }
    stopRec(outside(e));
  });
  recBtn.addEventListener('pointercancel', () => stopRec(true));
  recBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  // teclado: Enter/Espaço começa e termina
  recBtn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (e.repeat) return;
    if (rec.on) stopRec(false); else startRec();
  });

  // Player de áudio com forma de onda
  let playing = null;
  function voicePlayer(m) {
    const box = el('div', 'vp');
    const btn = el('button', 'vp-btn');
    btn.type = 'button';
    btn.title = 'Tocar';
    btn.append(icon('play'));
    const wave = el('div', 'vp-wave');
    const bars = (cls) => {
      const b = el('div', cls);
      for (const v of (m.media.wave?.length ? m.media.wave : Array(48).fill(0.3))) {
        const s = el('span');
        s.style.height = Math.max(12, Math.round(v * 100)) + '%';
        b.append(s);
      }
      return b;
    };
    const fill = el('div', 'vp-fill');
    fill.append(bars('vp-bars'));
    wave.append(bars('vp-bars'), fill);
    const dur = m.media.dur || 0;
    const time = el('span', 'vp-time', fmtDur(dur));
    box.append(btn, wave, time);
    let audio = null;
    const ensure = () => {
      if (audio) return audio;
      audio = new Audio(asset(m.media.id));
      audio.preload = 'auto';
      if (settings.outId && audio.setSinkId) audio.setSinkId(settings.outId).catch(() => {});
      audio.ontimeupdate = () => {
        const p = dur ? Math.min(1, audio.currentTime / dur) : 0;
        box.style.setProperty('--p', p * 100 + '%');
        time.textContent = fmtDur(audio.currentTime);
      };
      audio.onended = audio.onpause = () => {
        box.classList.remove('playing');
        btn.firstChild.replaceWith(icon('play'));
        if (audio.ended) { box.style.setProperty('--p', '0%'); time.textContent = fmtDur(dur); }
      };
      audio.onplay = () => { box.classList.add('playing'); btn.firstChild.replaceWith(icon('pause')); };
      audio.onerror = () => toast('Não foi possível tocar esse áudio neste navegador.');
      return audio;
    };
    btn.onclick = () => {
      const a = ensure();
      if (!a.paused) return a.pause();
      if (playing && playing !== a) playing.pause();
      playing = a;
      a.play().catch(() => toast('Toque de novo para ouvir.'));
    };
    wave.onclick = (e) => {
      const a = ensure();
      const r = wave.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      try { a.currentTime = p * dur; } catch {}
      if (a.paused) btn.click();
    };
    return box;
  }

  /* ---------------- fixadas ---------------- */
  function renderPinned() {
    const pins = [...chat.msgs.values()].filter((m) => m.pinned && !m.deleted).sort((a, b) => a.ts - b.ts);
    $('#pinned-bar').hidden = !pins.length;
    if (!pins.length) { $('#pinned-list').hidden = true; return; }
    const last = pins.at(-1);
    $('#pinned-preview').textContent = `${last.from.pub === state.pub ? 'Você' : last.from.name}: ${previewOf(last)}`;
    $('#pinned-count').textContent = pins.length > 1 ? `${pins.length} fixadas` : '';
    const ul = $('#pinned-list');
    ul.innerHTML = '';
    for (const m of pins.slice().reverse()) {
      const li = el('li');
      const go = el('button', 'pl-go');
      go.type = 'button';
      go.append(el('b', '', m.from.pub === state.pub ? 'Você' : m.from.name), el('span', '', previewOf(m)));
      go.onclick = () => { ul.hidden = true; jumpTo(m.id); };
      li.append(go);
      if (isOwner()) {
        const un = el('button', 'icon-btn');
        un.type = 'button';
        un.title = 'Desafixar';
        un.append(icon('close'));
        un.onclick = () => state.socket?.emit('msg-pin', { id: m.id, on: false });
        li.append(un);
      }
      ul.append(li);
    }
  }
  $('#pinned-toggle').onclick = () => {
    const pins = [...chat.msgs.values()].filter((m) => m.pinned && !m.deleted);
    if (pins.length === 1) return jumpTo(pins[0].id);
    $('#pinned-list').hidden = !$('#pinned-list').hidden;
  };

  /* ---------------- galeria da sessão ---------------- */
  function renderGallery() {
    const g = $('#gallery');
    g.innerHTML = '';
    const all = [...chat.msgs.values()].filter((m) => !m.deleted).sort((a, b) => b.ts - a.ts);
    const images = all.filter((m) => (m.kind === 'image' || m.kind === 'sticker') && m.media && !m.media.gone);
    const voices = all.filter((m) => m.kind === 'voice' && m.media && !m.media.gone);
    const links = [];
    for (const m of all) {
      if (m.embed) links.push({ m, url: m.embed.url, title: m.embed.title, sub: m.embed.sub });
      else for (const u of (m.text || '').match(URL_RE) || []) links.push({ m, url: u, title: u, sub: '' });
    }
    if (!images.length && !voices.length && !links.length) {
      g.append(el('p', 'muted gal-empty', 'Imagens, áudios e links enviados no chat aparecem aqui.'));
      return;
    }
    const section = (title, n) => { const s = el('section', 'gal-sec'); s.append(el('h3', '', `${title} (${n})`)); g.append(s); return s; };
    if (images.length) {
      const s = section('Imagens', images.length);
      const grid = el('div', 'gal-grid');
      for (const m of images) {
        const b = el('button', 'gal-img');
        b.type = 'button';
        b.title = `${m.from.name}, ${fmtTime(m.ts)}`;
        const img = el('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = asset(m.media.id);
        b.append(img);
        b.onclick = () => openLightbox(m.id);
        grid.append(b);
      }
      s.append(grid);
    }
    if (voices.length) {
      const s = section('Áudios', voices.length);
      for (const m of voices) {
        const row = el('div', 'gal-voice');
        row.append(el('span', 'gal-who', `${m.from.pub === state.pub ? 'Você' : m.from.name} · ${fmtTime(m.ts)}`), voicePlayer(m));
        s.append(row);
      }
    }
    if (links.length) {
      const s = section('Links', links.length);
      for (const l of links) {
        const a = el('a', 'gal-link');
        a.href = l.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer nofollow';
        a.append(el('span', 'gl-title', l.title), el('span', 'gl-sub', `${l.sub ? l.sub + ' · ' : ''}${l.m.from.pub === state.pub ? 'Você' : l.m.from.name}, ${fmtTime(l.m.ts)}`));
        s.append(a);
      }
    }
  }
  document.querySelector('.tab-btn[data-tab="media"]').addEventListener('click', renderGallery);

  /* ---------------- imagem ampliada ---------------- */
  const lb = { list: [], i: 0 };
  function openLightbox(id) {
    lb.list = [...chat.msgs.values()].filter((m) => (m.kind === 'image' || m.kind === 'sticker') && m.media && !m.media.gone && !m.deleted).sort((a, b) => a.ts - b.ts).map((m) => m.id);
    lb.i = Math.max(0, lb.list.indexOf(id));
    showLb();
    $('#lightbox').hidden = false;
    $('#lb-close').focus();
  }
  function showLb() {
    const m = chat.msgs.get(lb.list[lb.i]);
    if (!m) return closeLb();
    $('#lb-img').src = asset(m.media.id);
    $('#lb-img').alt = m.text || 'Imagem';
    $('#lb-caption').textContent = `${m.from.pub === state.pub ? 'Você' : m.from.name} · ${fmtTime(m.ts)}${m.text ? ' · ' + m.text : ''}`;
    $('#lb-download').href = asset(m.media.id);
    $('#lb-download').download = `cinecall-${m.id}.${(m.media.mime || 'image/webp').split('/')[1]}`;
    $('#lb-prev').hidden = lb.i <= 0;
    $('#lb-next').hidden = lb.i >= lb.list.length - 1;
  }
  function closeLb() { $('#lightbox').hidden = true; $('#lb-img').removeAttribute('src'); }
  $('#lb-close').onclick = closeLb;
  $('#lb-prev').onclick = () => { if (lb.i > 0) { lb.i--; showLb(); } };
  $('#lb-next').onclick = () => { if (lb.i < lb.list.length - 1) { lb.i++; showLb(); } };
  $('#lb-star').onclick = () => saveSticker(lb.list[lb.i]);
  $('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLb(); });
  document.addEventListener('keydown', (e) => {
    if ($('#lightbox').hidden) return;
    if (e.key === 'ArrowLeft') $('#lb-prev').click();
    else if (e.key === 'ArrowRight') $('#lb-next').click();
  });

  function closeOverlays() {
    closeCard();
    closeLb();
    closeEditor();
    cancelReply();
    $('#react-pop').hidden = true;
    $('#attach-menu').hidden = true;
    $('#sticker-pop').hidden = true;
    $('#pinned-list').hidden = true;
    if (rec.on) stopRec(true);
  }
  function rerenderChat() {
    for (const m of chat.msgs.values()) upsert(m, { quiet: true });
    renderPinned();
  }
  const busy = () => !$('#card-pop').hidden || !$('#lightbox').hidden || !$('#profile-modal').hidden || rec.on || !$('#react-pop').hidden;

  return {
    myProfile, profilePayload, syncProfile, rememberPerson, personGone, personByPub, refreshPerson,
    fillAvatar, makeAvatar, badgeRow, statusLine, openCard, openCardByPub, closeCard,
    onJoined, onMessage, onMessageUpdate, closeOverlays, busy, openEditor, rerenderChat,
    _test: { processImage, chat },
  };
})();
