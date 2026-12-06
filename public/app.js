'use strict';
/* CineCall — cliente
 * - WebRTC em malha (cada participante conecta direto com cada outro), com "perfect negotiation"
 * - Compartilhamento de tela troca a trilha de vídeo da câmera pela da tela (replaceTrack)
 * - Áudio da aba/sistema vai numa trilha extra (volume ajustável separado da voz)
 * - Prévia antes de entrar, escolha de dispositivos e qualidade, indicador de fala
 * - YouTube sincronizado via estado compartilhado no servidor
 */
const $ = (sel, el = document) => el.querySelector(sel);

const AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const QUALITY = {
  480: { width: { ideal: 640 }, height: { ideal: 480 }, bitrate: 800_000 },
  720: { width: { ideal: 1280 }, height: { ideal: 720 }, bitrate: 1_500_000 },
  1080: { width: { ideal: 1920 }, height: { ideal: 1080 }, bitrate: 2_500_000 },
};
// budget = banda total de envio dividida entre as pessoas (na chamada em malha, cada uma recebe uma cópia)
const SHARE_MODE = {
  // filme/jogo: 720p a 30 qps, leve de comprimir e de enviar (padrão)
  motion: { hint: 'motion', w: 1280, h: 720, fps: 30, budget: 8_000_000, min: 2_000_000, max: 4_000_000, degradation: 'balanced' },
  // máxima qualidade: 1080p, precisa de internet e PC melhores
  hd: { hint: 'motion', w: 1920, h: 1080, fps: 30, budget: 10_000_000, min: 2_500_000, max: 6_000_000, degradation: 'balanced' },
  // texto/apresentação: nitidez acima de tudo, poucos quadros
  detail: { hint: 'detail', w: 1920, h: 1080, fps: 15, budget: 6_000_000, min: 1_500_000, max: 4_000_000, degradation: 'maintain-resolution' },
};
const shareBitrate = (m) => Math.round(Math.min(m.max, Math.max(m.min, m.budget / Math.max(1, state.peers.size))));

function loadSettings() {
  const d = { camId: '', micId: '', outId: '', quality: '480', shareMode: 'motion' };
  try { return { ...d, ...JSON.parse(localStorage.getItem('cinecall-settings') || '{}') }; } catch { return d; }
}
const settings = loadSettings();
function saveSettings() { try { localStorage.setItem('cinecall-settings', JSON.stringify(settings)); } catch {} }

function videoConstraints(deviceId, exact = false) {
  const q = QUALITY[settings.quality] || QUALITY[480];
  const c = { width: q.width, height: q.height, frameRate: { ideal: 24, max: 30 } };
  if (deviceId) c.deviceId = exact ? { exact: deviceId } : { ideal: deviceId };
  else c.facingMode = 'user';
  return c;
}
function audioConstraints(deviceId, exact = false) {
  const c = { ...AUDIO_CONSTRAINTS };
  if (settings.nsAdvanced) c.noiseSuppression = false; // a supressão de ruído com IA substitui a do navegador
  if (deviceId) c.deviceId = exact ? { exact: deviceId } : { ideal: deviceId };
  return c;
}

const state = {
  socket: null,
  myId: null,
  name: '',
  room: '',
  iceServers: [],
  inCall: false,
  localStream: new MediaStream(), // microfone + câmera
  micTrack: null,
  camTrack: null,
  screenStream: null,
  media: { mic: false, cam: false, sharing: false, streamId: '' },
  peers: new Map(), // id -> peer
  localTile: null,
  unread: 0,
  clientId: '',            // identifica este navegador (para o dono poder remover alguém)
  owner: null,             // id de quem é o dono da sala
  controlMode: 'all',      // 'all' | 'owner'
  hasPassword: false,
  shareKind: null,         // 'screen' | 'file'
  queue: [],
  stream: null,            // o que alguém está assistindo pela extensão
  pub: '',                 // meu id público na sala (para mensagens, reações e perfil)
  people: new Map(),       // pub -> { pub, id, name, profile, presence, gone } (inclui quem já saiu, para o chat)
  pinnedPub: null,         // câmera fixada no palco
};
state.media.streamId = state.localStream.id; // permite aos outros separar "voz" de "áudio da tela"

/* ---------------- utilidades ---------------- */
function toast(msg, ms = 3500) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}
function randomRoom() {
  const words = ['sofa', 'pipoca', 'cinema', 'sessao', 'maratona', 'filme', 'serie', 'telao'];
  return words[Math.floor(Math.random() * words.length)] + '-' + Math.random().toString(36).slice(2, 6);
}
function sanitizeRoom(s) {
  return s.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 40);
}
// Cada pessoa ganha uma cor fixa (pelo nome): avatar, nome no chat e etiqueta do vídeo
const PERSON_COLORS = ['#7cc6fe', '#ff9f7f', '#b39dfc', '#6fe3b4', '#ff8fc4', '#ffc46b', '#9ad0ff', '#c6f07a'];
function colorOf(name) {
  let h = 0;
  for (const ch of String(name || '').toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return PERSON_COLORS[h % PERSON_COLORS.length];
}

// Cor de destaque da pessoa: a que ela escolheu no perfil ou, se não escolheu, uma fixa pelo nome
function accentOf(person) {
  return person?.profile?.accent || colorOf(person?.name || '');
}
const personOf = (id) => {
  if (!id || id === 'local' || id === state.myId) return { id: state.myId, pub: state.pub, name: state.name, profile: Social.myProfile(), presence: state.myPresence || null, me: true };
  const p = state.peers.get(id);
  return p ? { id, pub: p.pub, name: p.name, profile: p.profile, presence: p.presence, media: p.media } : null;
};

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
}
function store(key, val) { try { localStorage.setItem(key, val); } catch {} }
function load(key) { try { return localStorage.getItem(key); } catch { return null; } }

state.clientId = load('cinecall-client') || (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
store('cinecall-client', state.clientId);
const isOwner = () => !!state.myId && state.owner === state.myId;
const canControl = () => state.controlMode === 'all' || isOwner();
const nameOf = (id) => (id === state.myId ? state.name : state.peers.get(id)?.name) || '';

/* ---------------- entrada (com prévia) ---------------- */
const params = new URLSearchParams(location.search);
$('#name').value = load('cinecall-name') || '';
$('#room').value = params.get('sala') || '';
$('#random-room').onclick = () => { $('#room').value = randomRoom(); };
try {
  const notice = sessionStorage.getItem('cinecall-notice');
  if (notice) { sessionStorage.removeItem('cinecall-notice'); setTimeout(() => toast(notice, 7000), 300); }
} catch {}

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#name').value.trim().slice(0, 30);
  const room = sanitizeRoom($('#room').value);
  if (!name || !room) return toast('Preencha seu nome e o nome da sala.');
  $('#join-btn').disabled = true;
  $('#join-btn').textContent = 'Entrando…';
  await previewReady;
  await joinCall(name, room, $('#password').value);
});

function joinFailed(res) {
  $('#join-btn').disabled = false;
  $('#join-btn').textContent = 'Entrar na sala';
  state.socket?.disconnect();
  state.socket = null;
  toast(res.error, 6000);
  if (res.code === 'password-required' || res.code === 'password-wrong') {
    $('#password-label').firstChild.textContent = 'Senha da sala ';
    $('#password-label .opt').textContent = 'essa sala pede senha';
    $('#password').placeholder = 'Digite a senha da sala';
    $('#password').value = '';
    $('#password').focus();
  }
}

// Mostra quem já está na sala antes de entrar
let roomPreviewTimer = null;
async function updateRoomPreview() {
  const room = sanitizeRoom($('#room').value);
  const el = $('#room-preview');
  if (!room || state.inCall || state.socket) { if (!room) el.textContent = ''; return; }
  try {
    const d = await (await fetch('/api/server/room/' + encodeURIComponent(room))).json();
    if (sanitizeRoom($('#room').value) !== room || state.socket) return;
    if (!d.exists) { el.textContent = 'Sala vazia: você cria e vira o dono.'; return; }
    const names = d.names || [];
    const who = names.length
      ? (names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} e ${names.at(-1)}`) + (d.count > names.length ? ` e mais ${d.count - names.length}` : '')
      : `${d.count} ${d.count === 1 ? 'pessoa' : 'pessoas'}`;
    el.textContent = `Na sala agora: ${who}.` + (d.hasPassword ? ' Precisa de senha.' : '') + (d.waitingRoom ? ' O dono aprova quem entra.' : '');
    if (d.hasPassword) $('#password-label .opt').textContent = 'essa sala pede senha';
  } catch { el.textContent = ''; }
}
$('#room').addEventListener('input', () => { clearTimeout(roomPreviewTimer); roomPreviewTimer = setTimeout(updateRoomPreview, 350); });
$('#random-room').addEventListener('click', updateRoomPreview);
updateRoomPreview();
setInterval(() => { if (!state.inCall && !document.hidden) updateRoomPreview(); }, 10000);

$('#pv-mic').onclick = () => toggleMic();
$('#pv-cam').onclick = () => toggleCam();

// Liga câmera e microfone assim que a página abre, para a pessoa se ver antes de entrar
const previewReady = startPreview();

async function startPreview() {
  // espera social.js e audio-tools.js carregarem (eles vêm depois deste arquivo)
  if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#preview-status').textContent = 'Câmera bloqueada (abra por https:// ou localhost)';
    toast('Seu navegador bloqueou câmera/microfone. Abra o site por https:// (ou localhost).', 6000);
    updateControls();
    return;
  }
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(settings.micId), video: videoConstraints(settings.camId) });
  } catch {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(settings.micId) });
      toast('Câmera indisponível — você pode entrar só com áudio.');
    } catch {
      toast('Sem acesso ao microfone e à câmera. Você ainda pode ver, ouvir e usar o chat.', 5000);
    }
  }
  if (stream) {
    const rawMic = stream.getAudioTracks()[0] || null;
    state.micTrack = rawMic ? await AudioTools.wrapMic(rawMic) : null; // supressão de ruído com IA, se ligada
    state.camTrack = stream.getVideoTracks()[0] || null;
    [state.micTrack, state.camTrack].filter(Boolean).forEach((t) => state.localStream.addTrack(t));
  }
  if (state.micTrack && settings.pttMode === 'ptt') state.micTrack.enabled = false; // apertar para falar: começa mudo
  state.media.mic = !!state.micTrack?.enabled;
  state.media.cam = !!state.camTrack;
  $('#preview-status').hidden = true;
  if (state.micTrack) watchLevel('local', state.micTrack, () => state.localTile);
  updatePreview();
  updateControls();
  await refreshDevices();
  navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices);
}

function updatePreview() {
  if (!window.Social) return;
  const v = $('#preview-video');
  const track = state.camTrack;
  if (track && v.srcObject?.getVideoTracks()[0] !== track) v.srcObject = new MediaStream([track]);
  if (!track) v.srcObject = null;
  $('#preview-tile').classList.toggle('no-video', !state.media.cam);
  Social.fillAvatar($('#preview-avatar'), { name: $('#name').value || '?', profile: Social.myProfile(), me: true });
  $('#preview-tile').style.setProperty('--pc', accentOf({ name: $('#name').value || '?', profile: Social.myProfile() }));
}
$('#name').addEventListener('input', updatePreview);

async function joinCall(name, room, password) {
  state.name = name;
  state.room = room;
  state.password = password || '';
  store('cinecall-name', name);
  audioCtx(); // o clique em "Entrar" libera o áudio do navegador

  try {
    const r = await fetch('/api/server/config');
    const cfg = await r.json();
    state.iceServers = cfg.iceServers;
    state.turn = !!cfg.turn;
  } catch {
    state.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  connectSocket(); // a tela da chamada abre quando o servidor aceitar a entrada
}

function enterCallUI() {
  state.inCall = true;
  const room = state.room;
  setTimeout(updateTitle, 0);

  $('#preview-video').srcObject = null;
  $('#settings-slot').append($('#device-settings')); // ajustes passam para a janela
  $('#lobby').hidden = true;
  $('#call').hidden = false;
  $('#room-label').textContent = room;
  history.replaceState(null, '', '?sala=' + encodeURIComponent(room));
  if (window.matchMedia('(min-width: 761px)').matches) document.body.classList.add('panel-open');
  // Celulares (iPhone e Android) não deixam sites compartilharem a tela. Em vez de sumir com o
  // botão, ele explica o que dá para fazer pelo celular.
  if (!navigator.mediaDevices?.getDisplayMedia) {
    $('#btn-share').onclick = () => toast('O celular não deixa sites transmitirem a tela — isso é limite do iPhone/Android, não do CineCall. Pelo celular dá para assistir quem transmite do PC e usar o YouTube sincronizado no painel.', 9000);
  }

  state.localTile = makeTile('local', 'Você', true);
  updateLocalVideo();
  renderTileState(state.localTile, 'Você', state.media);
  updateControls();
  layout();
}

/* ---------------- servidor (socket.io) ---------------- */
function connectSocket() {
  // Só WebSocket: funciona igual no computador e na Vercel
  const socket = io({ path: '/api/server/socket.io', transports: ['websocket'] });
  state.socket = socket;

  socket.on('connect', doJoin);
  // Se a conexão com o servidor cair, a chamada continua (o vídeo vai direto entre os navegadores).
  // Só avisamos se a reconexão demorar.
  socket.on('disconnect', (reason) => {
    if (!state.inCall || reason === 'io client disconnect') return;
    clearTimeout(state.reconnectNotice);
    state.reconnectNotice = setTimeout(() => toast('Conexão com o servidor caiu. Tentando reconectar…'), 4000);
  });
  socket.on('peer-resumed', (info) => {
    const { oldId, newId, prev = [], name, media } = info;
    const p = findPeer([oldId, ...prev]);
    if (p) rekeyPeer(p, newId);
    else if (!state.peers.has(newId)) createPeer(newId, name, media, false, info);
    updateCount();
  });
  socket.on('peer-joined', (info) => {
    const { id, name, media } = info;
    createPeer(id, name, media, false, info); // espera a oferta de quem acabou de entrar
    addSystemMessage(`${name} entrou na sala`);
    playSound('join');
    updateCount();
  });
  socket.on('peer-left', ({ id }) => {
    const p = state.peers.get(id);
    if (p) { addSystemMessage(`${p.name} saiu`); playSound('leave'); Social.personGone(p.pub); }
    removePeer(id);
    updateCount();
  });
  socket.on('room-state', applyRoomState);
  socket.on('admitted', ({ token }) => { state.admitToken = token; doJoin(); });
  socket.on('entry-denied', () => joinFailed({ error: 'O dono da sala não aprovou a sua entrada.' }));
  socket.on('pending', renderPending);
  socket.on('poll', renderPoll);
  socket.on('poll-new', ({ by, question }) => { addSystemMessage(`${by} criou uma enquete: ${question}`); playSound('message'); });
  socket.on('typing', showTyping);
  socket.on('subtitle', showSubtitle);
  socket.on('room-password', (pw) => { state.roomPassword = pw; renderPasswordField(); });
  socket.on('force-mute', ({ by }) => {
    if (state.micTrack?.enabled) toggleMic();
    toast(`${by} desligou o seu microfone. Você pode ligar de novo quando quiser.`, 5000);
  });
  socket.on('kicked', ({ by }) => {
    try { sessionStorage.setItem('cinecall-notice', `${by} removeu você da sala.`); } catch {}
    leaveCall();
  });
  socket.on('denied', (msg) => { toastOnce(msg); syncPlayer(true); });
  socket.on('react', showReaction);
  socket.on('queue', renderQueue);
  socket.on('queue-added', ({ by, title }) => addSystemMessage(`${by} pôs na fila: ${title}`));
  socket.on('yt-title', ({ seq, title }) => { if (yt.shared?.seq === seq) { yt.shared.title = title; renderNowPlaying(); } });
  socket.on('stream', ({ state: st, action, by }) => {
    state.stream = st;
    renderStreamCard();
    if (action === 'open') addSystemMessage(`${by} está assistindo ${st.title} (${st.service}) pela extensão`);
  });
  socket.on('signal', ({ from, data }) => handleSignal(from, data));
  socket.on('peer-media', ({ id, media }) => {
    const p = state.peers.get(id);
    if (!p) return;
    p.media = media;
    renderTileState(p.tile, p.name, media);
    setPlayoutBuffer(p);
    renderPeople();
    layout();
  });
  socket.on('peer-profile', ({ id, name, profile, pub }) => {
    const p = state.peers.get(id);
    if (p) {
      p.name = name;
      p.profile = profile;
      Social.rememberPerson({ pub, id, name, profile, presence: p.presence });
      renderTileState(p.tile, p.name, p.media);
      renderPeople();
    }
    Social.refreshPerson(pub);
  });
  socket.on('peer-presence', ({ id, presence }) => {
    if (id === state.myId) { // a minha extensão: aparece no meu perfil também
      state.myPresence = presence;
      renderTileState(state.localTile, 'Você', state.media);
      renderPeople();
      return;
    }
    const p = state.peers.get(id);
    if (!p) return;
    p.presence = presence;
    Social.rememberPerson({ pub: p.pub, id, name: p.name, profile: p.profile, presence });
    renderTileState(p.tile, p.name, p.media);
    renderPeople();
    Social.refreshPerson(p.pub);
  });
  socket.on('msg', (m) => {
    Social.onMessage(m);
    if (m.from.pub !== state.pub && (document.hidden || !document.body.classList.contains('panel-open') || !$('#tab-chat').classList.contains('active'))) playSound('message');
  });
  socket.on('msg-update', (m) => Social.onMessageUpdate(m));
  socket.on('msg-pinned', ({ on, by }) => { if (on) addSystemMessage(`${by} fixou uma mensagem`); });
  socket.on('yt', onRemoteYt);
}

function doJoin() {
  const payload = { room: state.room, name: state.name, media: state.media, password: state.password, clientId: state.clientId, admitToken: state.admitToken, profile: Social.profilePayload() };
  if (state.inCall && state.myId) payload.resume = state.myId; // reconexão: pede o mesmo lugar na sala
  state.socket.emit('join', payload, (res) => {
    clearTimeout(state.reconnectNotice);
    if (res.waiting) { // sala de espera: aguarda o dono aprovar
      $('#join-btn').textContent = 'Esperando o dono aprovar…';
      $('#room-preview').textContent = 'Pedido enviado. Assim que o dono aprovar, você entra.';
      return;
    }
    state.admitToken = '';
    if (res.error) {
      if (!state.inCall) return joinFailed(res);
      try { sessionStorage.setItem('cinecall-notice', res.error); } catch {}
      return leaveCall();
    }
    state.myId = res.id;
    state.pub = res.pub || state.pub;
    if (!state.inCall) enterCallUI();
    if (res.resumed) {
      // Mesmo lugar: mantém as conexões de vídeo que já existem (achando cada pessoa pelo id atual ou pelos antigos)
      const keep = new Set();
      const missing = [];
      for (const rp of res.peers) {
        const p = findPeer([rp.id, ...(rp.prev || [])]);
        if (p) { if (p.id !== rp.id) rekeyPeer(p, rp.id); Object.assign(p, { name: rp.name, profile: rp.profile, presence: rp.presence, pub: rp.pub }); keep.add(p); }
        else if (!rp.away) missing.push(rp);
      }
      for (const p of [...state.peers.values()]) if (!keep.has(p)) removePeer(p.id);
      for (const p of state.peers.values()) p.polite = state.myId < p.id;
      for (const rp of missing) createPeer(rp.id, rp.name, rp.media, true, rp);
    } else {
      closeAllPeers(); // lugar perdido (ou primeira entrada): conecta com todos do zero
      for (const p of res.peers) createPeer(p.id, p.name, p.media, true, p); // quem entra inicia as conexões
    }
    Social.onJoined(res);
    applyRoomState(res);
    updateCount();
    applyYtState(res.yt);
    renderQueue(res.queue || []);
    state.stream = res.stream;
    renderStreamCard();
    renderPoll(res.poll);
    showSubtitle(res.subtitle);
  });
}

function applyRoomState({ owner, controlMode, hasPassword, waitingRoom }) {
  const wasOwner = isOwner();
  state.owner = owner;
  state.controlMode = controlMode;
  state.hasPassword = hasPassword;
  state.waitingRoom = !!waitingRoom;
  $('#waiting-room').checked = state.waitingRoom;
  if (!wasOwner && isOwner() && state.peers.size > 0) toast('Agora você é o dono da sala.');
  renderTileState(state.localTile, 'Você', state.media);
  forEachPeer((p) => renderTileState(p.tile, p.name, p.media));
  renderPeople();
  renderQueue(state.queue);
  if (wasOwner !== isOwner()) Social.rerenderChat(); // botões de fixar/apagar dependem de ser dono
}

function emitMedia() {
  state.socket?.emit('media', state.media);
  renderTileState(state.localTile, 'Você', state.media);
  updateControls();
}

function sendSignal(to, data) {
  state.socket.emit('signal', { to, data });
}

/* ---------------- WebRTC ---------------- */
function createPeer(id, name, media = {}, initiator = false, info = {}) {
  if (state.peers.has(id)) removePeer(id);
  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  const p = {
    id, name, pc, media,
    pub: info.pub || '', profile: info.profile || null, presence: info.presence || null, joinedAt: info.joinedAt || Date.now(),
    polite: state.myId < id, // quem é "educado" cede em caso de colisão de ofertas
    makingOffer: false,
    ignoreOffer: false,
    queue: Promise.resolve(),
    senders: {}, // mic | video | screenAudio
    audios: new Map(), // track.id -> <audio>
    vol: { voice: 1, screen: 1 },
    pendingTracks: !initiator, // quem responde só anexa suas trilhas ao receber a 1ª oferta (evita colisão)
    tile: makeTile(id, name, false),
  };
  state.peers.set(id, p);
  Social.rememberPerson({ pub: p.pub, id, name, profile: p.profile, presence: p.presence });
  renderPeople();
  p.tile.classList.add('connecting');
  renderTileState(p.tile, name, media);

  pc.onnegotiationneeded = async () => {
    try {
      p.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(p.id, { description: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
    } catch (err) {
      console.warn('negotiation', err);
    } finally {
      p.makingOffer = false;
    }
  };
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendSignal(p.id, { candidate: candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    p.tile.classList.toggle('connecting', s !== 'connected');
    if (s === 'connected') forEachPeer(applyVideoParams); // entrou alguém: redivide a banda
    if (s === 'failed') pc.restartIce();
  };
  pc.ontrack = ({ track, streams }) => attachRemoteTrack(p, track, streams[0]);

  // Se o vídeo não conectar, avisa (em vez de ficar "conectando…" para sempre sem explicação)
  setTimeout(() => {
    if (state.peers.get(p.id) !== p || pc.connectionState === 'connected') return;
    toastOnce(state.turn
      ? `O vídeo com ${p.name} não conectou. Tente sair e entrar na sala de novo.`
      : `O vídeo com ${p.name} não conectou. A rede pode estar bloqueando a conexão direta; veja Ajustes › Conexões de vídeo.`);
    renderDiag();
  }, 15000);

  if (initiator) {
    // Garante canais de áudio e vídeo mesmo sem microfone/câmera, para o outro lado conseguir enviar
    addOutgoing(p);
    if (!p.senders.mic) p.senders.mic = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
    if (!p.senders.video) p.senders.video = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
    preferH264(pc);
    // Se não conectar em 15 s, tenta de novo
    setTimeout(() => { if (state.peers.get(p.id) === p && pc.connectionState !== 'connected') pc.restartIce(); }, 15000);
  }

  layout();
  return p;
}

// O que eu envio para esse participante
function addOutgoing(p) {
  p.pendingTracks = false;
  setSender(p, 'mic', state.micTrack, state.localStream);
  setSender(p, 'video', currentVideoTrack(), state.localStream);
  if (state.media.sharing) setSender(p, 'screenAudio', screenAudioTrack(), state.screenStream);
}

function findPeer(ids) {
  for (const id of ids) if (state.peers.has(id)) return state.peers.get(id);
  return null;
}

// Alguém reconectou ao servidor com um novo id: a conexão de vídeo continua, só muda o nome dela
function rekeyPeer(p, newId) {
  const oldId = p.id;
  state.peers.delete(oldId);
  p.id = newId;
  p.polite = state.myId < newId;
  p.tile.dataset.id = newId;
  state.peers.set(newId, p);
  Social.rememberPerson({ pub: p.pub, id: newId, name: p.name, profile: p.profile, presence: p.presence });
  const level = meter.items.get(oldId);
  if (level) { meter.items.delete(oldId); meter.items.set(newId, level); }
  renderPeople();
}

function setSender(p, key, track, stream) {
  if (p.pendingTracks) return; // será anexado quando a oferta chegar
  if (p.senders[key]) p.senders[key].replaceTrack(track).catch((e) => console.warn('replaceTrack', e));
  else if (track) p.senders[key] = p.pc.addTrack(track, stream);
}
function forEachPeer(fn) { for (const p of state.peers.values()) fn(p); }

function handleSignal(from, data) {
  const p = state.peers.get(from);
  if (!p) return;
  p.queue = p.queue.then(() => processSignal(p, data)).catch((e) => console.warn('signal', e));
}

async function processSignal(p, { description, candidate }) {
  const pc = p.pc;
  if (description) {
    const collision = description.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
    p.ignoreOffer = !p.polite && collision;
    if (p.ignoreOffer) return;
    await pc.setRemoteDescription(description);
    if (description.type === 'offer') {
      if (p.pendingTracks) addOutgoing(p); // reaproveita os canais oferecidos
      preferH264(pc);
      await pc.setLocalDescription();
      sendSignal(p.id, { description: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
    }
  } else if (candidate) {
    try { await pc.addIceCandidate(candidate); } catch (e) { if (!p.ignoreOffer) console.warn('ice', e); }
  }
}

function attachRemoteTrack(p, track, stream) {
  if (track.kind === 'video') {
    setTimeout(() => setPlayoutBuffer(p), 0);
    const v = $('video', p.tile);
    v.srcObject = new MediaStream([track]);
    v.play().catch(() => {});
  } else {
    // Cada trilha de áudio toca num <audio> separado: "voz" (microfone) ou "screen" (áudio da tela)
    const kind = !stream || !p.media.streamId || stream.id === p.media.streamId ? 'voice' : 'screen';
    const a = document.createElement('audio');
    a.autoplay = true;
    a.dataset.kind = kind;
    a.volume = p.vol[kind];
    a.srcObject = new MediaStream([track]);
    if (settings.outId && a.setSinkId) a.setSinkId(settings.outId).catch(() => {});
    $('#audios').append(a);
    p.audios.set(track.id, a);
    a.play().catch(needAudioUnlock);
    if (kind === 'voice') watchLevel(p.id, track, () => p.tile);
    else setPlayoutBuffer(p);
  }
  if (stream && !stream._cinecallWatched) {
    stream._cinecallWatched = true;
    stream.addEventListener('removetrack', (e) => {
      const a = p.audios.get(e.track.id);
      if (a) { a.remove(); p.audios.delete(e.track.id); }
    });
  }
}

// O navegador bloqueou o som (comum no iPhone): mostra um botão até a pessoa tocar
function needAudioUnlock() {
  $('#audio-unlock').hidden = false;
}
$('#audio-unlock').onclick = () => {
  audioCtx();
  document.querySelectorAll('#audios audio').forEach((a) => a.play().catch(() => {}));
  $('#audio-unlock').hidden = true;
};

function removePeer(id) {
  const p = state.peers.get(id);
  if (!p) return;
  p.pc.close();
  unwatchLevel(p.id);
  const oldTile = p.tile;
  oldTile.classList.add('leaving');
  setTimeout(() => { oldTile.remove(); layout(); }, 250);
  p.audios.forEach((a) => a.remove());
  state.peers.delete(id);
  forEachPeer(applyVideoParams);
  renderPeople();
  layout();
}
function closeAllPeers() { [...state.peers.keys()].forEach(removePeer); }

/* ---------------- controles de mídia ---------------- */
const currentVideoTrack = () => (state.media.sharing ? state.screenStream?.getVideoTracks()[0] : state.camTrack) || null;
// O que aparece no meu próprio quadrinho: ao transmitir um arquivo, eu já vejo o player no palco
const localPreviewTrack = () => (state.shareKind === 'file' ? state.camTrack : currentVideoTrack()) || null;
const screenAudioTrack = () => state.screenStream?.getAudioTracks()[0] || null;

function afterLocalMediaChange() {
  updatePreview();
  updateLocalVideo();
  if (state.inCall) emitMedia();
  else updateControls();
}

async function toggleMic() {
  if (AudioTools.pttBlocksToggle()) return;
  if (!state.micTrack) {
    if (!(await setMicrophone(settings.micId, false))) return;
    state.micTrack.enabled = true;
  } else {
    state.micTrack.enabled = !state.micTrack.enabled;
  }
  state.media.mic = state.micTrack.enabled;
  afterLocalMediaChange();
}

async function toggleCam() {
  if (!state.camTrack) {
    if (!(await setCamera(settings.camId, false))) return;
    state.camTrack.enabled = true;
  } else {
    state.camTrack.enabled = !state.camTrack.enabled;
  }
  state.media.cam = state.camTrack.enabled;
  afterLocalMediaChange();
}

// Troca (ou liga) a câmera. exact=true quando a pessoa escolheu um dispositivo específico.
async function setCamera(deviceId, exact = true) {
  const old = state.camTrack;
  const wasEnabled = old ? old.enabled : true;
  // Algumas webcams não abrem duas vezes ao mesmo tempo: solta a atual antes
  if (old) { old.stop(); state.localStream.removeTrack(old); }
  let track = null;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(deviceId, exact) });
    track = s.getVideoTracks()[0];
  } catch {
    toast('Não foi possível usar essa câmera com essa qualidade.');
    if (old) { // tenta voltar para a câmera anterior em 480p
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { ...QUALITY[480], deviceId: old.getSettings().deviceId } });
        track = s.getVideoTracks()[0];
      } catch {}
    }
  }
  state.camTrack = track;
  if (track) {
    track.enabled = wasEnabled;
    state.localStream.addTrack(track);
  }
  state.media.cam = !!track && track.enabled;
  if (!state.media.sharing) forEachPeer((p) => { setSender(p, 'video', track, state.localStream); applyVideoParams(p); });
  afterLocalMediaChange();
  refreshDevices();
  return !!track;
}

async function setMicrophone(deviceId, exact = true) {
  const old = state.micTrack;
  const wasEnabled = old ? old.enabled : true;
  let track = null;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId, exact) });
    track = await AudioTools.wrapMic(s.getAudioTracks()[0]);
  } catch {
    toast('Não foi possível usar esse microfone.');
    return false;
  }
  if (old) { old.stop(); state.localStream.removeTrack(old); }
  track.enabled = wasEnabled;
  state.micTrack = track;
  state.localStream.addTrack(track);
  state.media.mic = track.enabled;
  forEachPeer((p) => setSender(p, 'mic', track, state.localStream));
  watchLevel('local', track, () => state.localTile);
  afterLocalMediaChange();
  refreshDevices();
  return true;
}

async function setOutput(deviceId) {
  settings.outId = deviceId;
  saveSettings();
  for (const a of document.querySelectorAll('#audios audio')) {
    try { await a.setSinkId?.(deviceId); } catch {}
  }
}

// Antes de abrir a janela do Chrome, mostra como compartilhar vídeos de sites (a janela do Chrome
// fica por cima de tudo, então o aviso precisa vir antes). Dá para desligar com "Não mostrar de novo".
function askShare() {
  if (state.media.sharing) return stopShare();
  if (settings.skipShareHint) return toggleShare();
  $('#share-skip').checked = false;
  $('#share-modal').hidden = false;
  $('#share-go').focus();
}
$('#share-hint-on').checked = !settings.skipShareHint;
$('#share-hint-on').onchange = (e) => { settings.skipShareHint = !e.target.checked; saveSettings(); };
$('#share-go').onclick = () => {
  if ($('#share-skip').checked) { settings.skipShareHint = true; saveSettings(); $('#share-hint-on').checked = false; }
  $('#share-modal').hidden = true;
  toggleShare(); // o clique conta como permissão do usuário para abrir a janela do Chrome
};
$('#share-cancel').onclick = $('#share-close').onclick = () => { $('#share-modal').hidden = true; };
$('#share-modal').addEventListener('pointerdown', (e) => { if (e.target.id === 'share-modal') $('#share-modal').hidden = true; });

async function toggleShare() {
  if (state.media.sharing) return stopShare();
  const mode = SHARE_MODE[settings.shareMode] || SHARE_MODE.motion;
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({
      // displaySurface 'browser': a janela de escolha já abre na aba "Guia do Chrome"
      video: { displaySurface: 'browser', width: { ideal: mode.w, max: mode.w }, height: { ideal: mode.h, max: mode.h }, frameRate: { ideal: mode.fps, max: 30 } },
      // áudio de filme/música: sem os filtros de voz (eles cortam e abafam o som)
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',  // tira a guia do próprio CineCall da lista
      surfaceSwitching: 'include',    // permite trocar de guia sem parar de compartilhar
      preferCurrentTab: false,
    });
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Não foi possível compartilhar a tela.');
    return;
  }
  startShareStream(s, 'screen');
  if (!screenAudioTrack()) toast('A tela foi compartilhada sem som. Para levar o áudio, escolha "Guia do Chrome" e deixe ligado "Compartilhar áudio da guia". Janelas não enviam som; na tela inteira, ligue "Compartilhar áudio do sistema".', 9000);
  else if (s.getVideoTracks()[0].getSettings().displaySurface && s.getVideoTracks()[0].getSettings().displaySurface !== 'browser') {
    toast('Dica: vídeos de plataformas de streaming ficam pretos ao compartilhar janela ou tela inteira. Para eles, compartilhe a guia do Chrome.', 8000);
  }
}

// Envia para a sala um stream de tela ou de arquivo de vídeo
function startShareStream(s, kind) {
  const mode = SHARE_MODE[kind === 'file' ? 'motion' : settings.shareMode] || SHARE_MODE.motion;
  state.screenStream = s;
  state.shareKind = kind;
  const v = s.getVideoTracks()[0];
  v.contentHint = mode.hint;
  if (kind === 'screen') v.addEventListener('ended', stopShare); // botão "parar compartilhamento" do navegador
  state.media.sharing = true;
  forEachPeer((p) => {
    setSender(p, 'video', v, state.localStream);
    setSender(p, 'screenAudio', screenAudioTrack(), s);
    applyVideoParams(p);
  });
  updateLocalVideo();
  emitMedia();
}

// Vídeo do computador: toca num player aqui e transmite imagem + som para a sala
async function startFileShare(file) {
  const v = $('#file-video');
  if (!v.captureStream && !v.mozCaptureStream) return toast('Seu navegador não consegue transmitir arquivos. Use o Chrome ou o Edge.');
  if (state.media.sharing) stopShare();
  if (yt.shared && canControl()) state.socket?.emit('yt', { action: 'stop' });
  v.src = URL.createObjectURL(file);
  v.dataset.name = file.name;
  $('#file-wrap').hidden = false;
  layout();
  try {
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('formato')); });
    await v.play();
  } catch {
    closeFilePlayer();
    return toast('Não foi possível abrir esse arquivo. Formatos que funcionam: MP4 (H.264) e WebM.', 6000);
  }
  const s = v.captureStream ? v.captureStream() : v.mozCaptureStream();
  for (let i = 0; i < 20 && !s.getVideoTracks().length; i++) await new Promise((r) => setTimeout(r, 100));
  if (!s.getVideoTracks().length) { closeFilePlayer(); return toast('Não foi possível transmitir esse vídeo.'); }
  // se o áudio aparecer depois, envia também
  s.addEventListener('addtrack', () => { if (state.shareKind === 'file') forEachPeer((p) => setSender(p, 'screenAudio', screenAudioTrack(), s)); });
  startShareStream(s, 'file');
  state.socket?.emit('chat', `▶ Transmitindo o vídeo "${file.name}"`);
}

// Legenda (.srt ou .vtt): aparece no seu player e é enviada, fala por fala, para quem assiste
const subs = { cues: [], last: '', timer: null, url: '' };
const toSec = (t) => t.replace(',', '.').split(':').reduce((acc, n) => acc * 60 + Number(n), 0);
function parseSubtitles(text) {
  const cues = [];
  for (const block of text.replace(/\r/g, '').replace(/^\uFEFF/, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = lines[i].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (!m) continue;
    const txt = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').trim();
    if (txt) cues.push({ start: toSec(m[1]), end: toSec(m[2]), text: txt });
  }
  return cues.sort((a, b) => a.start - b.start);
}
async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1252').decode(buf); } // legendas brasileiras antigas costumam vir assim
}
async function loadSubtitles(file) {
  if (state.shareKind !== 'file') return toast('Escolha o vídeo primeiro e depois a legenda.');
  const cues = parseSubtitles(await readTextFile(file));
  if (!cues.length) return toast('Não encontrei falas nesse arquivo. Use uma legenda .srt ou .vtt.');
  clearSubtitles();
  subs.cues = cues;
  // no seu player, como trilha de legenda normal
  const fmt = (t) => new Date(t * 1000).toISOString().slice(11, 23);
  const vtt = 'WEBVTT\n\n' + cues.map((c) => `${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}`).join('\n\n');
  subs.url = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
  const track = document.createElement('track');
  Object.assign(track, { kind: 'subtitles', label: 'Legenda', srclang: 'pt', src: subs.url, default: true });
  $('#file-video').append(track);
  track.addEventListener('load', () => { track.track.mode = 'showing'; });
  // para quem assiste: manda a fala atual sempre que ela muda
  subs.timer = setInterval(() => {
    const t = $('#file-video').currentTime;
    const cue = subs.cues.find((c) => t >= c.start && t <= c.end);
    const text = cue ? cue.text : '';
    if (text !== subs.last) { subs.last = text; state.socket?.emit('subtitle', text); }
  }, 150);
  $('#sub-status').hidden = false;
  $('#sub-status').textContent = `Legenda: ${file.name} (${cues.length} falas). Todos veem junto com o vídeo.`;
}
function clearSubtitles() {
  clearInterval(subs.timer);
  if (subs.last) state.socket?.emit('subtitle', '');
  subs.cues = [];
  subs.last = '';
  $('#file-video').querySelectorAll('track').forEach((t) => t.remove());
  if (subs.url) URL.revokeObjectURL(subs.url);
  subs.url = '';
  $('#sub-status').hidden = true;
}
$('#sub-input').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) loadSubtitles(f);
};
$('#sub-btn').addEventListener('click', (e) => {
  if (state.shareKind !== 'file') { e.preventDefault(); toast('Escolha o vídeo primeiro e depois a legenda.'); }
});

function closeFilePlayer() {
  clearSubtitles();
  const v = $('#file-video');
  v.pause();
  if (v.src) URL.revokeObjectURL(v.src);
  v.removeAttribute('src');
  v.load();
  $('#file-wrap').hidden = true;
  layout();
}

function stopShare() {
  if (!state.media.sharing) return;
  if (state.shareKind === 'file') closeFilePlayer();
  else state.screenStream.getTracks().forEach((t) => t.stop());
  state.screenStream = null;
  state.shareKind = null;
  state.media.sharing = false;
  forEachPeer((p) => {
    setSender(p, 'video', state.camTrack, state.localStream);
    setSender(p, 'screenAudio', null);
    applyVideoParams(p);
  });
  updateLocalVideo();
  emitMedia();
}

function setShareMode(mode) {
  settings.shareMode = mode;
  saveSettings();
  const v = state.screenStream?.getVideoTracks()[0];
  if (v) {
    const m = SHARE_MODE[mode];
    v.contentHint = m.hint;
    v.applyConstraints({ width: { ideal: m.w, max: m.w }, height: { ideal: m.h, max: m.h }, frameRate: { ideal: m.fps, max: 30 } }).catch(() => {});
    forEachPeer(applyVideoParams);
  }
}

// Limita a banda e define a prioridade (fluidez x nitidez) do vídeo enviado a cada pessoa
// Quando alguém compartilha tela/vídeo, quem assiste guarda ~0,3 s antes de exibir: pequenas
// oscilações da internet deixam de virar travadas. Imagem e áudio da tela atrasam igual (ficam
// sincronizados); a voz continua sem atraso. Sem compartilhamento, volta ao normal (tempo real).
function setPlayoutBuffer(p) {
  const target = p.media?.sharing ? 300 : null;
  for (const r of p.pc.getReceivers()) {
    const kind = r.track?.kind;
    const isScreenAudio = kind === 'audio' && [...p.audios.entries()].some(([tid, a]) => tid === r.track.id && a.dataset.kind === 'screen');
    if (kind !== 'video' && !isScreenAudio) continue;
    try {
      if ('jitterBufferTarget' in r) r.jitterBufferTarget = target;
      else if ('playoutDelayHint' in r) r.playoutDelayHint = target === null ? null : target / 1000;
    } catch {}
  }
}

// Coloca o H.264 na frente: PCs e celulares têm chip próprio para ele, então comprimir o vídeo
// não pesa no processador (com o processador cheio, o navegador baixa a resolução e a imagem embaça)
function preferH264(pc) {
  try {
    const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
    if (!caps || !caps.some((c) => c.mimeType === 'video/H264')) return;
    const rank = (c) => (c.mimeType === 'video/H264' ? 0 : /VP8|VP9|AV1/.test(c.mimeType) ? 1 : 2);
    const sorted = [...caps].sort((a, b) => rank(a) - rank(b));
    for (const t of pc.getTransceivers()) {
      const kind = t.receiver?.track?.kind;
      if (kind === 'video' && t.setCodecPreferences && !t.stopped) t.setCodecPreferences(sorted);
    }
  } catch (e) { console.warn('codec', e); }
}

async function applyVideoParams(p) {
  const sender = p.senders.video;
  if (!sender || !sender.track) return;
  const params = sender.getParameters();
  if (!params.encodings || !params.encodings.length) return; // conexão ainda negociando
  const enc = params.encodings[0];
  if (state.media.sharing) {
    const m = SHARE_MODE[state.shareKind === 'file' ? 'motion' : settings.shareMode] || SHARE_MODE.motion;
    enc.maxBitrate = shareBitrate(m);
    enc.maxFramerate = m.fps;
    const h = sender.track.getSettings?.().height || 0;
    enc.scaleResolutionDownBy = h > m.h ? h / m.h : 1; // vídeo maior que o modo pede: reduz no envio
    params.degradationPreference = m.degradation;
  } else {
    enc.maxBitrate = (QUALITY[settings.quality] || QUALITY[480]).bitrate;
    enc.maxFramerate = 30;
    params.degradationPreference = 'balanced';
  }
  try {
    await sender.setParameters(params);
  } catch {
    delete params.degradationPreference; // nem todo navegador aceita
    try { await sender.setParameters(params); } catch (e) { console.warn('setParameters', e); }
  }
}

function updateLocalVideo() {
  const tile = state.localTile;
  if (!tile) return;
  const track = localPreviewTrack();
  const v = $('video', tile);
  if (v.srcObject?.getVideoTracks()[0] !== track) v.srcObject = track ? new MediaStream([track]) : null;
  tile.classList.toggle('mirror', state.shareKind !== 'screen');
}

const setIcon = (el, name) => $('use', el)?.setAttribute('href', '#i-' + name);

function updateControls() {
  const { mic, cam, sharing } = state.media;
  for (const id of ['#btn-mic', '#pv-mic']) {
    $(id).classList.toggle('off', !mic);
    $(id + ' .lbl').textContent = mic ? 'Microfone' : 'Mudo';
    $(id).title = mic ? 'Desligar microfone' : 'Ligar microfone';
    setIcon($(id), mic ? 'mic' : 'mic-off');
  }
  for (const id of ['#btn-cam', '#pv-cam']) {
    $(id).classList.toggle('off', !cam);
    $(id + ' .lbl').textContent = cam ? 'Câmera' : 'Câmera desligada';
    $(id).title = cam ? 'Desligar câmera' : 'Ligar câmera';
    setIcon($(id), cam ? 'cam' : 'cam-off');
  }
  $('#btn-share').classList.toggle('on-accent', sharing);
  $('#btn-share .lbl').textContent = !sharing ? 'Compartilhar tela' : state.shareKind === 'file' ? 'Parar o vídeo' : 'Parar de compartilhar';
}

/* ---------------- configurações (dispositivos e qualidade) ---------------- */
async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  fillSelect($('#sel-cam'), devices.filter((d) => d.kind === 'videoinput'), state.camTrack?.getSettings().deviceId, 'Câmera');
  fillSelect($('#sel-mic'), devices.filter((d) => d.kind === 'audioinput'), (state.micTrack?._raw || state.micTrack)?.getSettings().deviceId, 'Microfone');
  const outs = devices.filter((d) => d.kind === 'audiooutput');
  const canChooseOutput = 'setSinkId' in HTMLMediaElement.prototype && outs.length > 0;
  $('#out-wrap').hidden = !canChooseOutput;
  if (canChooseOutput) fillSelect($('#sel-out'), outs, settings.outId || 'default', 'Saída');
}

function fillSelect(sel, list, current, fallback) {
  sel.innerHTML = '';
  if (!list.length) {
    sel.append(new Option('Nenhum encontrado', ''));
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  list.forEach((d, i) => sel.append(new Option(d.label || `${fallback} ${i + 1}`, d.deviceId)));
  if (current && list.some((d) => d.deviceId === current)) sel.value = current;
}

$('#sel-quality').value = settings.quality;
$('#sel-share').value = settings.shareMode;
$('#sel-cam').onchange = (e) => { settings.camId = e.target.value; saveSettings(); setCamera(settings.camId); };
$('#sel-mic').onchange = (e) => { settings.micId = e.target.value; saveSettings(); setMicrophone(settings.micId); };
$('#sel-out').onchange = (e) => setOutput(e.target.value);
$('#sel-share').onchange = (e) => setShareMode(e.target.value);
$('#sel-quality').onchange = (e) => {
  settings.quality = e.target.value;
  saveSettings();
  if (state.camTrack) setCamera(state.camTrack.getSettings().deviceId || settings.camId);
};

/* ---------------- indicador de fala (nível do áudio) ---------------- */
const meter = { ctx: null, items: new Map() };

function audioCtx() {
  if (!meter.ctx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return null;
    meter.ctx = new C();
  }
  if (meter.ctx.state === 'suspended') meter.ctx.resume().catch(() => {});
  return meter.ctx;
}
// O navegador só libera o áudio depois de um clique ou tecla
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => meter.ctx?.resume().catch(() => {})));

function watchLevel(key, track, getTile) {
  unwatchLevel(key);
  const ctx = audioCtx();
  if (!ctx || !track) return;
  const src = ctx.createMediaStreamSource(new MediaStream([track]));
  const an = ctx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  meter.items.set(key, { src, an, data: new Float32Array(an.fftSize), getTile, until: 0, level: 0 });
}
function unwatchLevel(key) {
  const it = meter.items.get(key);
  if (!it) return;
  it.src.disconnect();
  meter.items.delete(key);
}

setInterval(() => {
  const now = performance.now();
  for (const [key, it] of meter.items) {
    it.an.getFloatTimeDomainData(it.data);
    let sum = 0;
    for (const v of it.data) sum += v * v;
    it.level = Math.sqrt(sum / it.data.length);
    const muted = key === 'local' && !state.media.mic;
    if (!muted && it.level > 0.02) it.until = now + 400;
    const speaking = now < it.until;
    it.getTile()?.classList.toggle('speaking', speaking);
    if (key === 'local') $('#preview-tile').classList.toggle('speaking', speaking);
  }
  const local = meter.items.get('local');
  $('#mic-meter').style.width = (local && state.media.mic ? Math.min(100, local.level * 500) : 0) + '%';
}, 100);

/* ---------------- interface: blocos de vídeo ---------------- */
function makeTile(id, name, isLocal) {
  const tile = document.createElement('div');
  tile.className = 'tile' + (isLocal ? ' local' : '');
  tile.dataset.id = id;
  tile.innerHTML = `
    <video autoplay playsinline muted></video>
    <div class="avatar"></div>
    <button class="label" type="button" title="Ver perfil"><span class="badges"></span><span class="name"></span><span class="status-mini"></span></button>
    <div class="sub-overlay" hidden></div>
    <div class="tile-actions">
      ${isLocal ? '' : '<button class="vol-btn" title="Volume desta pessoa"><svg class="i"><use href="#i-volume"/></svg></button>'}
      ${isLocal || !pipSupported() ? '' : '<button class="pip-btn" title="Janela flutuante (continua vendo em outros apps)"><svg class="i"><use href="#i-pip"/></svg></button>'}
      ${isLocal ? '' : '<button class="unpin-btn" title="Desafixar do palco" hidden><svg class="i"><use href="#i-pin"/></svg></button>'}
      <button class="fs" title="Tela cheia"><svg class="i"><use href="#i-expand"/></svg></button>
    </div>
    ${isLocal ? '' : `<div class="vol-pop" hidden>
      <label><span>Voz <b data-out="voice">100%</b></span><input type="range" min="0" max="100" value="100" data-kind="voice"></label>
      <label><span>Áudio da tela <b data-out="screen">100%</b></span><input type="range" min="0" max="100" value="100" data-kind="screen"></label>
    </div>`}`;
  $('.fs', tile).onclick = () => toggleFullscreen(tile);
  $('.label', tile).onclick = (e) => { e.stopPropagation(); Social.openCard(tile.dataset.id, $('.label', tile)); };
  $('.avatar', tile).onclick = (e) => { e.stopPropagation(); Social.openCard(tile.dataset.id, $('.avatar', tile)); };
  $('.pip-btn', tile)?.addEventListener('click', () => togglePip($('video', tile)));
  $('.unpin-btn', tile)?.addEventListener('click', () => { state.pinnedPub = null; layout(); });
  $('video', tile).setAttribute('autopictureinpicture', ''); // iPhone: vira janela flutuante ao sair do app
  tile.classList.add('entering');
  setTimeout(() => tile.classList.remove('entering'), 400);
  tile.ondblclick = (e) => { if (!e.target.closest('.vol-pop, .tile-actions')) $('.fs', tile).click(); };
  if (!isLocal) {
    const pop = $('.vol-pop', tile);
    $('.vol-btn', tile).onclick = () => {
      pop.hidden = !pop.hidden;
      tile.classList.toggle('vol-open', !pop.hidden);
    };
    pop.addEventListener('input', (e) => {
      const kind = e.target.dataset.kind;
      if (kind) setPeerVolume(tile.dataset.id, kind, e.target.value / 100);
    });
  }
  $('#grid').append(tile);
  return tile;
}

// Janela flutuante (picture-in-picture): o vídeo continua numa janelinha sobre outros apps
function pipSupported() {
  const v = document.createElement('video');
  return !!(document.pictureInPictureEnabled || v.webkitSupportsPresentationMode?.('picture-in-picture'));
}
async function togglePip(v) {
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); if (document.pictureInPictureElement === v) return; }
    if (v.requestPictureInPicture && document.pictureInPictureEnabled) await v.requestPictureInPicture();
    else if (v.webkitSetPresentationMode) v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  } catch { toast('O navegador não deixou abrir a janela flutuante agora.'); }
}

// Legenda vinda de quem transmite um vídeo do computador. Atrasa um pouco para acompanhar
// a reserva de reprodução (~0,3 s) que o vídeo da tela tem em quem assiste.
let subtitleTimer = null;
function showSubtitle(sub) {
  clearTimeout(subtitleTimer);
  subtitleTimer = setTimeout(() => {
    document.querySelectorAll('.tile .sub-overlay').forEach((el) => { el.hidden = true; el.textContent = ''; });
    if (!sub || !sub.text) return;
    const p = state.peers.get(sub.id);
    const el = p && $('.sub-overlay', p.tile);
    if (!el) return;
    el.textContent = sub.text;
    el.hidden = false;
  }, 350);
}

// Tela cheia: no computador e no Android a tela inteira do bloco; no iPhone (que não permite isso)
// usa o player nativo do vídeo, que também gira com o celular. Sem nenhum dos dois, ocupa a janela.
function toggleFullscreen(tile) {
  const v = $('video', tile);
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  if (tile.classList.contains('fs-fake')) return tile.classList.remove('fs-fake');
  const req = tile.requestFullscreen || tile.webkitRequestFullscreen;
  if (req && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) return req.call(tile);
  if (v.webkitEnterFullscreen && v.srcObject) {
    v.addEventListener('webkitendfullscreen', () => v.play().catch(() => {}), { once: true });
    try { return v.webkitEnterFullscreen(); } catch {}
  }
  tile.classList.add('fs-fake');
}

function setPeerVolume(id, kind, value) {
  const p = state.peers.get(id);
  if (!p) return;
  p.vol[kind] = value;
  for (const a of p.audios.values()) if (a.dataset.kind === kind) a.volume = value;
  $(`[data-out="${kind}"]`, p.tile).textContent = Math.round(value * 100) + '%';
  setIcon($('.vol-btn', p.tile), p.vol.voice === 0 ? 'volume-off' : 'volume');
}

// Fecha o controle de volume ao clicar fora dele
document.addEventListener('pointerdown', (e) => {
  document.querySelectorAll('.tile.vol-open').forEach((t) => {
    if (!t.contains(e.target)) { $('.vol-pop', t).hidden = true; t.classList.remove('vol-open'); }
  });
});

function renderTileState(tile, name, media = {}) {
  if (!tile) return;
  const person = personOf(tile.dataset.id) || { name };
  tile.style.setProperty('--pc', accentOf(person));
  $('.name', tile).textContent = name;
  Social.fillAvatar($('.avatar', tile), person);
  tile.dataset.frame = person.profile?.frame || 'none';
  const st = Social.statusLine(person);
  $('.status-mini', tile).textContent = st.emoji || '';
  $('.label', tile).title = st.full ? `${person.name}: ${st.full}` : 'Ver perfil';
  tile.classList.toggle('no-video', !media.cam && !media.sharing);
  tile.classList.toggle('sharing', !!media.sharing);
  if (!tile) return;
  const id = tile.dataset.id === 'local' ? state.myId : tile.dataset.id;
  $('.badges', tile).innerHTML =
    (id && id === state.owner ? '<svg class="i crown" aria-label="Dono da sala"><use href="#i-crown"/></svg>' : '') +
    (media.sharing ? '<svg class="i share" aria-label="Compartilhando a tela"><use href="#i-screen"/></svg>' : '') +
    (media.mic ? '' : '<svg class="i off" aria-label="Microfone desligado"><use href="#i-mic-off"/></svg>');
}

// Quem está compartilhando tela vai para o palco (grande). O vídeo do YouTube também.
function layout() {
  const stage = $('#stage');
  const grid = $('#grid');
  const tiles = [state.localTile, ...[...state.peers.values()].map((p) => p.tile)].filter(Boolean);
  if (state.pinnedPub && ![...state.peers.values()].some((p) => p.pub === state.pinnedPub)) state.pinnedPub = null;
  for (const t of tiles) {
    const pinned = !t.classList.contains('local') && !!state.pinnedPub && state.peers.get(t.dataset.id)?.pub === state.pinnedPub;
    t.classList.toggle('pinned', pinned);
    const ub = $('.unpin-btn', t);
    if (ub) ub.hidden = !pinned;
    const target = (t.classList.contains('sharing') || pinned) && !t.classList.contains('local') ? stage : grid;
    if (t.parentElement !== target) {
      target.append(t);
      $('video', t).play().catch(() => {});
    }
  }
  const hasStage = !!stage.querySelector('.tile') || yt.active || !$('#file-wrap').hidden;
  document.body.classList.toggle('has-stage', hasStage);
  grid.dataset.count = grid.querySelectorAll('.tile').length;
}

function updateCount() {
  const n = state.peers.size + 1;
  $('#count').textContent = n === 1 ? 'só você' : `${n} pessoas`;
}

/* ---------------- chat (mensagens: veja social.js) ---------------- */
function addSystemMessage(text) {
  const li = document.createElement('li');
  li.className = 'system';
  li.textContent = text;
  pushMessage(li);
}
function pushMessage(li) {
  const ul = $('#messages');
  const atBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 60;
  ul.append(li);
  if (atBottom) ul.scrollTop = ul.scrollHeight;
}
// Conta mensagem não lida (número na aba Chat, bolinha no botão e número no título da aba)
function noteIncoming(fromMe) {
  if (fromMe) return;
  const chatVisible = document.body.classList.contains('panel-open') && $('#tab-chat').classList.contains('active');
  if (document.hidden) { state.titleUnread = (state.titleUnread || 0) + 1; updateTitle(); }
  if (!chatVisible) {
    state.unread++;
    $('#unread').textContent = state.unread;
    $('#unread').hidden = false;
    $('#unread-dot').hidden = document.body.classList.contains('panel-open');
  }
}
function clearUnread() { state.unread = 0; $('#unread').hidden = true; $('#unread-dot').hidden = true; }

// "Fulano está digitando…"
const typers = new Map(); // id -> { name, timer }
function showTyping({ id, name }) {
  clearTimeout(typers.get(id)?.timer);
  typers.set(id, { name, timer: setTimeout(() => hideTyping(id), 3500) });
  renderTyping();
}
function hideTyping(id) {
  clearTimeout(typers.get(id)?.timer);
  typers.delete(id);
  renderTyping();
}
function renderTyping() {
  const names = [...typers.values()].map((t) => t.name);
  $('#typing').hidden = !names.length;
  $('#typing').textContent = names.length === 1 ? `${names[0]} está digitando…` : names.length ? `${names.slice(0, -1).join(', ')} e ${names.at(-1)} estão digitando…` : '';
}
$('#chat-input').addEventListener('input', () => { if ($('#chat-input').value.trim()) state.socket?.emit('typing'); });

// Título da aba: "(2) sala · CineCall" quando chegam mensagens com a aba em segundo plano
function updateTitle() {
  const base = state.inCall ? `${state.room} · CineCall` : 'CineCall';
  document.title = state.titleUnread ? `(${state.titleUnread}) ${base}` : base;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { state.titleUnread = 0; updateTitle(); } });


/* ---------------- painel e botões ---------------- */
function showTab(name) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'chat') clearUnread();
  if (name === 'people') $('.tab-btn[data-tab=people]').classList.remove('attention');
}
document.querySelectorAll('.tab-btn').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
$('#btn-panel').onclick = () => {
  document.body.classList.toggle('panel-open');
  if ($('#tab-chat').classList.contains('active')) clearUnread();
};
$('#close-panel').onclick = () => document.body.classList.remove('panel-open');
$('#btn-mic').onclick = toggleMic;
$('#btn-cam').onclick = toggleCam;
if (navigator.mediaDevices?.getDisplayMedia) $('#btn-share').onclick = askShare;
$('#file-input').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) startFileShare(f);
};
$('#btn-settings').onclick = () => { refreshDevices(); $('#settings-modal').hidden = false; renderDiag(); };

/* ---------------- diagnóstico das conexões ---------------- */
// Descobre por onde o vídeo está passando: rede local, internet direta ou servidor TURN
async function routeOf(p) {
  try {
    const stats = await p.pc.getStats();
    let pair = null;
    stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
    if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
    if (!pair) return '';
    const types = [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType];
    if (types.includes('relay')) return 'pelo servidor TURN';
    if (types.every((t) => t === 'host')) return 'direto, pela rede local';
    return 'direto, pela internet';
  } catch { return ''; }
}
const LIMIT_REASON = { cpu: 'processador do PC sobrecarregado', bandwidth: 'internet', other: 'outro motivo' };
// Resolução que estou enviando e recebendo de cada pessoa, e por que caiu (se caiu)
async function videoStats(p) {
  try {
    const stats = await p.pc.getStats();
    let out = null, inn = null, codec = '';
    stats.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video' && r.frameWidth) out = r;
      if (r.type === 'inbound-rtp' && r.kind === 'video' && r.frameWidth) inn = r;
    });
    if (out?.codecId) codec = (stats.get(out.codecId)?.mimeType || '').replace('video/', '');
    const fmt = (r) => `${r.frameWidth}×${r.frameHeight}${r.framesPerSecond ? ` a ${Math.round(r.framesPerSecond)} qps` : ''}`;
    const parts = [];
    if (out) {
      let t = `enviando ${fmt(out)}${codec ? ` (${codec})` : ''}`;
      if (out.qualityLimitationReason && out.qualityLimitationReason !== 'none') t += `, reduzido por: ${LIMIT_REASON[out.qualityLimitationReason] || out.qualityLimitationReason}`;
      parts.push(t);
    }
    if (inn) parts.push(`recebendo ${fmt(inn)}`);
    return parts.join(' · ');
  } catch { return ''; }
}

async function renderDiag() {
  const ul = $('#diag-list');
  if (!ul) return;
  const items = [];
  for (const p of state.peers.values()) {
    const st = p.pc.connectionState;
    let text = st === 'connected' ? 'Conectado' : st === 'failed' ? 'Falhou' : st === 'disconnected' ? 'Instável, tentando de novo' : 'Conectando…';
    let detail = '';
    if (st === 'connected') { const r = await routeOf(p); if (r) text += ', ' + r; detail = await videoStats(p); }
    items.push([p.name, text, st, detail]);
  }
  ul.innerHTML = '';
  if (!items.length) { const li = document.createElement('li'); li.textContent = 'Ninguém mais na sala ainda.'; ul.append(li); }
  for (const [name, text, st, detail] of items) {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = name;
    const sp = document.createElement('span');
    sp.textContent = text;
    sp.className = st === 'connected' ? 'ok' : st === 'failed' ? 'bad' : '';
    li.append(b, sp);
    if (detail) {
      const d = document.createElement('small');
      d.className = 'diag-detail';
      d.textContent = detail;
      li.append(d);
    }
    ul.append(li);
  }
  $('#diag-turn').textContent = state.turn
    ? 'Servidor TURN ativado: se a conexão direta falhar, o vídeo passa por ele.'
    : 'Servidor TURN desativado. Se alguém ficar em "Conectando…" (comum com celular e PC no mesmo Wi-Fi, 4G ou rede de empresa), ative um TURN gratuito: veja o README do projeto.';
}
setInterval(() => { if (!$('#settings-modal').hidden) renderDiag(); }, 2000);
$('#settings-close').onclick = () => { $('#settings-modal').hidden = true; };
$('#settings-modal').addEventListener('pointerdown', (e) => { if (e.target.id === 'settings-modal') $('#settings-modal').hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('#settings-modal').hidden = true; $('#share-modal').hidden = true; Social.closeOverlays(); } });
function leaveCall() {
  state.socket?.disconnect();
  closeAllPeers();
  state.localStream.getTracks().forEach((t) => t.stop());
  if (state.shareKind === 'screen') state.screenStream?.getTracks().forEach((t) => t.stop());
  location.href = location.pathname + '?sala=' + encodeURIComponent(state.room); // volta para a entrada com a sala preenchida
}
$('#btn-leave').onclick = leaveCall;
$('#copy-link').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); toast('Link copiado! Mande para quem vai entrar.'); }
  catch { prompt('Copie o link da sala:', location.href); }
};

/* ---------------- YouTube sincronizado ---------------- */
const YT_ENDED = 0, YT_PLAYING = 1, YT_PAUSED = 2, YT_BUFFERING = 3, YT_CUED = 5, YT_UNSTARTED = -1;
const yt = {
  active: false,
  player: null,
  ready: false,
  apiPromise: null,
  shared: null,        // { videoId, playing, time, at }  (at = performance.now() local)
  suppressUntil: 0,    // ignora eventos causados por comandos que nós mesmos aplicamos
  lastStable: null,
};

function parseYouTubeId(input) {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    let id = null;
    if (u.hostname.endsWith('youtu.be')) id = u.pathname.slice(1, 12);
    else if (u.searchParams.get('v')) id = u.searchParams.get('v').slice(0, 11);
    else {
      const m = u.pathname.match(/\/(embed|shorts|live|v)\/([\w-]{11})/);
      if (m) id = m[2];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}

function loadYtApi() {
  if (window.YT?.Player) return Promise.resolve();
  if (!yt.apiPromise) {
    yt.apiPromise = new Promise((resolve, reject) => {
      window.onYouTubeIframeAPIReady = resolve;
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { yt.apiPromise = null; reject(new Error('YouTube indisponível')); };
      document.head.append(s);
    });
  }
  return yt.apiPromise;
}

const sharedTime = () => {
  const s = yt.shared;
  if (!s) return 0;
  return s.playing ? s.time + (performance.now() - s.at) / 1000 : s.time;
};
const setShared = (st) => { yt.shared = st ? { ...st, at: performance.now() } : null; };
const suppress = (ms = 1500) => { yt.suppressUntil = performance.now() + ms; };

function onRemoteYt({ state: st, action, by, from }) {
  if (from !== state.myId) {
    const verbs = { load: 'colocou um vídeo', play: 'deu play', pause: 'pausou', stop: 'encerrou o vídeo', next: 'passou para o próximo vídeo' };
    if (action === 'wait') addSystemMessage(`Esperando ${by} carregar o vídeo…`);
    else if (action === 'resume') addSystemMessage('Todo mundo pronto, continuando.');
    else if (verbs[action] && from) addSystemMessage(`${by} ${verbs[action]}`);
  }
  applyYtState(st);
}

async function applyYtState(st) {
  setShared(st);
  renderNowPlaying();
  if (!st) return hideYt();
  if (state.shareKind === 'file' && canControl()) stopShare(); // um vídeo de cada vez no palco
  yt.active = true;
  $('#yt-wrap').hidden = false;
  layout();
  try { await loadYtApi(); } catch { return toast('Não foi possível carregar o player do YouTube.'); }
  if (!yt.player) {
    suppress(3000);
    yt.player = new YT.Player('yt-player', {
      videoId: st.videoId,
      width: '100%',
      height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, start: Math.floor(sharedTime()) },
      events: {
        onReady: () => { yt.ready = true; syncPlayer(true); checkYtBlocked(); },
        onStateChange: onYtStateChange,
        onError: () => toast('Esse vídeo não pode ser reproduzido aqui (o dono pode ter bloqueado a incorporação).', 6000),
      },
    });
    return;
  }
  if (yt.ready) syncPlayer(true);
}

function syncPlayer(force) {
  const s = yt.shared, pl = yt.player;
  if (!s || !pl || !yt.ready) return;
  const target = sharedTime();
  const st = pl.getPlayerState();
  const currentId = pl.getVideoData?.()?.video_id;
  suppress();
  if (currentId !== s.videoId || (!s.playing && (st === YT_UNSTARTED || st === YT_CUED))) {
    yt.lastStable = null;
    if (s.playing) pl.loadVideoById({ videoId: s.videoId, startSeconds: target });
    else pl.cueVideoById({ videoId: s.videoId, startSeconds: target });
    return;
  }
  if (Math.abs(pl.getCurrentTime() - target) > (force ? 0.75 : 2)) pl.seekTo(target, true);
  if (s.playing && st !== YT_PLAYING && st !== YT_BUFFERING) pl.playVideo();
  if (!s.playing && (st === YT_PLAYING || st === YT_BUFFERING) && !yt.reportedBuffering) pl.pauseVideo(); // quem está carregando continua carregando
  checkYtBlocked();
}

// iPhone e alguns navegadores não deixam o vídeo tocar com som sem um toque na tela
let ytCheckTimer = null;
function checkYtBlocked() {
  clearTimeout(ytCheckTimer);
  ytCheckTimer = setTimeout(() => {
    const s = yt.shared, pl = yt.player;
    if (!s || !pl || !yt.ready) return;
    const st = pl.getPlayerState();
    const blocked = (s.playing && st !== YT_PLAYING && st !== YT_BUFFERING) || pl.isMuted();
    $('#yt-unlock').hidden = !blocked;
  }, 2500);
}
$('#yt-unlock').onclick = () => {
  const pl = yt.player;
  if (!pl) return;
  pl.unMute();
  pl.setVolume(100);
  suppress();
  if (yt.shared?.playing) { pl.seekTo(sharedTime(), true); pl.playVideo(); }
  $('#yt-unlock').hidden = true;
  checkYtBlocked();
};

function onYtStateChange({ data: st }) {
  if (st === YT_PLAYING && !yt.player.isMuted()) $('#yt-unlock').hidden = true; // tocou com som: some o aviso
  const s = yt.shared;
  if (!s) return;
  const prevStable = yt.lastStable;
  if (st !== YT_BUFFERING) yt.lastStable = st;

  // Travou para carregar por mais de 1 s com o vídeo rodando: pede para a sala esperar
  if (st === YT_BUFFERING && s.playing && !yt.reportedBuffering) {
    clearTimeout(yt.bufferTimer);
    yt.bufferTimer = setTimeout(() => {
      if (yt.player.getPlayerState() === YT_BUFFERING && yt.shared?.playing) {
        yt.reportedBuffering = yt.shared.seq;
        state.socket?.emit('yt-buffer', { seq: yt.shared.seq, on: true });
      }
    }, 1000);
  } else if (st !== YT_BUFFERING) {
    clearTimeout(yt.bufferTimer);
    if (yt.reportedBuffering) {
      state.socket?.emit('yt-buffer', { seq: yt.reportedBuffering, on: false });
      yt.reportedBuffering = null;
      if (st === YT_PLAYING && s.waiting) { suppress(); yt.player.pauseVideo(); return; } // pronto: volta junto com os outros
    }
  }

  if (performance.now() < yt.suppressUntil) {
    if (st === YT_PLAYING && !s.playing) yt.player.pauseVideo(); // seekTo pode dar play sozinho
    return;
  }
  const cur = yt.player.getCurrentTime();
  if (st === YT_ENDED) {
    state.socket?.emit('yt', { action: 'ended', seq: s.seq, time: cur });
    return;
  }
  const wantsChange = (st === YT_PLAYING && (!s.playing || (Math.abs(cur - sharedTime()) > 1.5 && prevStable === YT_PLAYING))) || (st === YT_PAUSED && s.playing);
  if (wantsChange && !canControl()) { // modo "só o dono controla": volta para onde a sala está
    toastOnce('Só o dono da sala controla os vídeos agora.');
    return syncPlayer(true);
  }
  if (st === YT_PLAYING) {
    if (!s.playing) return sendYt('play', cur);                 // alguém (eu) deu play
    if (Math.abs(cur - sharedTime()) > 1.5) {
      if (prevStable === YT_PLAYING) sendYt('play', cur);       // eu pulei para outro ponto
      else { suppress(); yt.player.seekTo(sharedTime(), true); } // eu estava atrasado: alcança os outros
    }
  } else if (st === YT_PAUSED && s.playing) {
    sendYt('pause', cur);
  }
}

function sendYt(action, time) {
  if (yt.shared) setShared({ ...yt.shared, playing: action === 'play', time });
  state.socket?.emit('yt', { action, time });
}

// Corrige desvios a cada 2 s (conexões lentas, abas em segundo plano, avanço com vídeo pausado)
setInterval(() => {
  const s = yt.shared, pl = yt.player;
  if (!s || !pl || !yt.ready || performance.now() < yt.suppressUntil) return;
  const st = pl.getPlayerState();
  const cur = pl.getCurrentTime();
  if (s.playing && st === YT_PLAYING && Math.abs(cur - sharedTime()) > 2) { suppress(); pl.seekTo(sharedTime(), true); }
  if (!s.playing && st === YT_PAUSED && Math.abs(cur - s.time) > 1.5) {
    if (canControl()) sendYt('pause', cur);
    else { suppress(); pl.seekTo(s.time, true); }
  }
}, 2000);

function hideYt() {
  $('#yt-unlock').hidden = true;
  renderNowPlaying();
  yt.active = false;
  yt.lastStable = null;
  $('#yt-wrap').hidden = true;
  if (yt.player && yt.ready) { suppress(); yt.player.stopVideo(); }
  layout();
}

function readYtInput() {
  const id = parseYouTubeId($('#yt-url').value);
  if (!id) { toast('Esse link não é de um vídeo do YouTube.'); return null; }
  $('#yt-url').value = '';
  return id;
}
$('#yt-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!canControl()) return toast('Só o dono da sala pode trocar o vídeo agora. Use "Pôr na fila".');
  const id = readYtInput();
  if (id) state.socket?.emit('yt', { action: 'load', videoId: id });
});
$('#yt-queue-btn').onclick = () => {
  const id = readYtInput();
  if (!id) return;
  state.socket?.emit('queue-add', id);
  if (yt.shared) toast('Vídeo adicionado à fila.');
};
$('#yt-next').onclick = () => state.socket?.emit('yt', { action: 'next' });
$('#yt-sync').onclick = () => (yt.shared ? syncPlayer(true) : toast('Nenhum vídeo tocando.'));
$('#yt-stop').onclick = () => yt.shared && state.socket?.emit('yt', { action: 'stop' });

function renderNowPlaying() {
  const s = yt.shared;
  $('#now-playing').hidden = !s;
  if (!s) return;
  $('#np-title').textContent = s.title || 'Vídeo do YouTube';
  $('#yt-next').hidden = !canControl() || state.queue.length === 0;
  $('#yt-stop').hidden = !canControl();
}

function renderQueue(list) {
  state.queue = list || [];
  const ol = $('#queue');
  ol.innerHTML = '';
  for (const item of state.queue) {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.className = 'q-text';
    const title = document.createElement('span');
    title.className = 'q-title';
    title.textContent = item.title;
    const by = document.createElement('span');
    by.className = 'q-by';
    by.textContent = 'por ' + item.by;
    text.append(title, by);
    li.append(text);
    if (canControl()) {
      const rm = document.createElement('button');
      rm.className = 'icon-btn';
      rm.title = 'Tirar da fila';
      rm.innerHTML = '<svg class="i"><use href="#i-close"/></svg>';
      rm.onclick = () => state.socket?.emit('queue-remove', item.id);
      li.append(rm);
    }
    ol.append(li);
  }
  renderNowPlaying();
}

/* ---------------- extensão: o que estão assistindo ---------------- */
function renderStreamCard() {
  const card = $('#stream-card');
  const st = state.stream;
  card.hidden = !st;
  if (!st) return;
  card.innerHTML = '';
  const t = document.createElement('p');
  t.className = 'st-title';
  t.textContent = st.title;
  const m = document.createElement('p');
  m.className = 'st-meta';
  m.textContent = `${st.service}, aberto por ${st.by}. Abra o mesmo título com a extensão ligada para assistir junto.`;
  card.append(t, m);
  if (/^https:\/\//.test(st.url)) {
    const a = document.createElement('a');
    a.className = 'text-btn';
    a.href = st.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Abrir o mesmo título';
    card.append(a);
  }
}

/* ---------------- pessoas e poderes do dono ---------------- */
function renderPeople() {
  const ul = $('#people');
  if (!ul || !state.myId) return;
  ul.innerHTML = '';
  const list = [{ ...personOf(state.myId), media: state.media }, ...[...state.peers.values()].map((p) => ({ ...personOf(p.id), media: p.media || {} }))];
  for (const person of list) {
    const li = document.createElement('li');
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'p-main';
    main.title = 'Ver perfil';
    main.onclick = () => Social.openCard(person.id, main);
    const av = Social.makeAvatar(person, 'p-avatar');
    const nm = document.createElement('span');
    nm.className = 'p-name';
    const strong = document.createElement('span');
    strong.className = 'p-title';
    strong.textContent = person.name + (person.me ? ' (você)' : '');
    strong.style.color = accentOf(person);
    nm.append(strong, Social.badgeRow(person, true));
    const st = Social.statusLine(person);
    const small = document.createElement('small');
    small.textContent = st.full || (person.id === state.owner ? 'Dono da sala' : '');
    if (small.textContent) nm.append(small);
    const icons = document.createElement('span');
    icons.className = 'p-icons';
    icons.innerHTML =
      (person.id === state.owner ? '<svg class="i owner"><use href="#i-crown"/></svg>' : '') +
      (person.media.sharing ? '<svg class="i"><use href="#i-screen"/></svg>' : '') +
      (person.media.mic ? '' : '<svg class="i"><use href="#i-mic-off"/></svg>');
    main.append(av, nm, icons);
    li.append(main);
    if (isOwner() && !person.me) {
      const actions = document.createElement('span');
      actions.className = 'p-actions';
      const mk = (label, fn, cls = '') => {
        const b = document.createElement('button');
        b.textContent = label;
        if (cls) b.className = cls;
        b.onclick = fn;
        actions.append(b);
      };
      if (person.media.mic) mk('Silenciar', () => admin('mute', person.id));
      mk('Tornar dono', () => { if (confirmAction(`Passar o posto de dono para ${person.name}?`)) admin('owner', person.id); });
      mk('Remover', () => { if (confirmAction(`Remover ${person.name} da sala? A pessoa não conseguirá voltar enquanto a sala estiver aberta.`)) admin('kick', person.id); }, 'danger-text');
      li.append(actions);
    }
    ul.append(li);
  }
  $('#owner-tools').hidden = !isOwner();
  $('#pending-box').hidden = !(state.pending || []).length || !isOwner();
  $('#control-mode').value = state.controlMode;
  renderPasswordField();
  const owner = state.owner && nameOf(state.owner);
  $('#not-owner-note').textContent = isOwner() ? '' : owner ? `${owner} é o dono da sala.${state.controlMode === 'owner' ? ' Só essa pessoa controla os vídeos agora.' : ''}` : '';
}
function renderPending(list = []) {
  state.pending = list;
  $('#pending-box').hidden = !list.length || !isOwner();
  const ul = $('#pending-list');
  ul.innerHTML = '';
  for (const p of list) {
    const li = document.createElement('li');
    const nm = document.createElement('span');
    nm.textContent = p.name;
    const ok = document.createElement('button');
    ok.className = 'primary small-btn';
    ok.textContent = 'Aceitar';
    ok.onclick = () => admin('admit', p.id);
    const no = document.createElement('button');
    no.className = 'text-btn small-btn danger-text';
    no.textContent = 'Recusar';
    no.onclick = () => admin('deny', p.id);
    li.append(nm, no, ok);
    ul.append(li);
  }
  const fresh = list.filter((p) => !state.knownPending?.has(p.id));
  state.knownPending = new Set(list.map((p) => p.id));
  if (fresh.length && isOwner()) {
    playSound('join');
    toast(`${fresh.map((p) => p.name).join(', ')} quer entrar na sala. Aprove na aba Pessoas.`, 6000);
    $('.tab-btn[data-tab=people]').classList.add('attention');
  }
  if (!list.length) $('.tab-btn[data-tab=people]').classList.remove('attention');
}
$('#waiting-room').onchange = (e) => {
  admin('waiting', null, e.target.checked);
  toast(e.target.checked ? 'Sala de espera ligada: você aprova quem entra.' : 'Sala de espera desligada: entra quem tiver o link (e a senha, se houver).');
};

function admin(action, target, value) { state.socket?.emit('admin', { action, target, value }); }
function confirmAction(text) { return window.confirm(text); }
$('#control-mode').onchange = (e) => admin('control', null, e.target.value);
// O dono vê a senha atual e pode alterar ou tirar
function renderPasswordField() {
  const input = $('#room-password');
  if (document.activeElement !== input) input.value = state.roomPassword || '';
  $('#pw-save').textContent = state.hasPassword ? 'Alterar senha' : 'Definir senha';
  $('#pw-remove').hidden = !state.hasPassword;
  $('#password-status').textContent = state.hasPassword ? 'Quem entrar precisa dessa senha.' : 'A sala está aberta para quem tiver o link.';
}
$('#pw-eye').onclick = () => {
  const input = $('#room-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  setIcon($('#pw-eye'), show ? 'eye-off' : 'eye');
  $('#pw-eye').title = $('#pw-eye').ariaLabel = show ? 'Esconder senha' : 'Mostrar senha';
};
$('#password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const pw = $('#room-password').value.trim();
  if (!pw) return toast('Digite a nova senha. Para deixar a sala sem senha, use "Tirar a senha".');
  if (state.hasPassword && pw === state.roomPassword) return toast('Essa já é a senha da sala.');
  admin('password', null, pw);
  toast(state.hasPassword ? 'Senha alterada. Quem entrar agora vai precisar da nova senha.' : 'Senha definida. Quem entrar agora vai precisar dela.');
  $('#room-password').blur();
});
$('#pw-remove').onclick = () => {
  if (!confirmAction('Tirar a senha? Qualquer pessoa com o link vai poder entrar.')) return;
  admin('password', null, '');
  toast('Senha removida. A sala está aberta para quem tiver o link.');
};

let lastToast = { msg: '', at: 0 };
function toastOnce(msg) {
  const now = Date.now();
  if (lastToast.msg === msg && now - lastToast.at < 4000) return;
  lastToast = { msg, at: now };
  toast(msg);
}

/* ---------------- enquete ---------------- */
function renderPoll(poll) {
  state.poll = poll;
  const box = $('#poll');
  box.hidden = !poll;
  if (!poll) return;
  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'poll-head';
  const q = document.createElement('p');
  q.className = 'poll-q';
  q.textContent = poll.question;
  const meta = document.createElement('p');
  meta.className = 'poll-meta';
  meta.textContent = `Enquete de ${poll.by} · ${poll.total} ${poll.total === 1 ? 'voto' : 'votos'}${poll.closed ? ' · encerrada' : ''}`;
  head.append(q, meta);
  box.append(head);
  const max = Math.max(1, ...poll.options.map((o) => o.count));
  poll.options.forEach((o, i) => {
    const b = document.createElement('button');
    b.className = 'poll-opt-btn' + (poll.mine === i ? ' mine' : '') + (poll.closed && o.count === max && o.count > 0 ? ' winner' : '');
    b.disabled = poll.closed;
    b.style.setProperty('--pct', poll.total ? Math.round((o.count / poll.total) * 100) + '%' : '0%');
    const t = document.createElement('span');
    t.textContent = o.text;
    const c = document.createElement('b');
    c.textContent = o.count;
    b.append(t, c);
    b.onclick = () => state.socket?.emit('poll-vote', { id: poll.id, option: i });
    box.append(b);
  });
  if (poll.byId === state.myId || isOwner()) {
    const act = document.createElement('button');
    act.className = 'text-btn small-btn';
    act.textContent = poll.closed ? 'Tirar a enquete' : 'Encerrar votação';
    act.onclick = () => state.socket?.emit('poll-close', { id: poll.id, remove: poll.closed });
    box.append(act);
  }
}
$('#poll-new-btn').onclick = () => {
  $('#poll-form').hidden = !$('#poll-form').hidden;
  if (!$('#poll-form').hidden) $('#poll-question').focus();
};
$('#poll-cancel').onclick = () => { $('#poll-form').hidden = true; };
$('#poll-add-opt').onclick = () => {
  const n = document.querySelectorAll('#poll-options .poll-opt').length;
  if (n >= 6) return toast('No máximo 6 opções.');
  const inp = document.createElement('input');
  inp.className = 'poll-opt';
  inp.maxLength = 60;
  inp.placeholder = `Opção ${n + 1} (opcional)`;
  $('#poll-options').append(inp);
  inp.focus();
};
$('#poll-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const options = [...document.querySelectorAll('#poll-options .poll-opt')].map((i) => i.value.trim()).filter(Boolean);
  if (options.length < 2) return toast('Coloque pelo menos 2 opções.');
  state.socket?.emit('poll-create', { question: $('#poll-question').value, options });
  $('#poll-form').reset();
  $('#poll-form').hidden = true;
});

/* ---------------- modo cinema ---------------- */
// Com algo no palco (tela, vídeo ou YouTube), as barras somem depois de uns segundos parado
let idleTimer = null;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(goIdle, 3500);
}
function goIdle() {
  const busy = !state.inCall || !document.body.classList.contains('has-stage') || !$('#settings-modal').hidden || !$('#share-modal').hidden || Social.busy()
    || !$('#react-tray').hidden || !$('#poll-form').hidden || document.querySelector('.tile.vol-open')
    || document.activeElement?.matches('input, textarea, select');
  if (busy) return wake();
  document.body.classList.add('idle');
}
['pointermove', 'pointerdown', 'keydown', 'touchstart', 'wheel'].forEach((ev) => document.addEventListener(ev, wake, { passive: true }));
wake();

/* ---------------- reações ---------------- */
const EMOJIS = ['😂', '😮', '😍', '🔥', '👏', '😱'];
function sendReaction(emoji) { state.socket?.emit('react', emoji); }
function showReaction({ id, name, emoji }) {
  const layer = $('#reactions');
  const el = document.createElement('div');
  el.className = 'reaction';
  el.style.left = 8 + Math.random() * 80 + '%';
  el.style.setProperty('--drift', (Math.random() * 80 - 40).toFixed(0) + 'px');
  const e = document.createElement('span');
  e.className = 'emoji';
  e.textContent = emoji;
  const w = document.createElement('span');
  w.className = 'who';
  w.textContent = id === state.myId ? 'Você' : name;
  el.append(e, w);
  layer.append(el);
  setTimeout(() => el.remove(), 3300);
}
$('#btn-react').onclick = () => { $('#react-tray').hidden = !$('#react-tray').hidden; };
$('#react-tray').addEventListener('click', (e) => {
  const b = e.target.closest('[data-emoji]');
  if (b) sendReaction(b.dataset.emoji);
});
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.react-wrap')) $('#react-tray').hidden = true;
});

/* ---------------- sons de aviso (gerados, sem arquivos) ---------------- */
settings.sounds = settings.sounds !== false;
$('#sounds-on').checked = settings.sounds;
$('#sounds-on').onchange = (e) => { settings.sounds = e.target.checked; saveSettings(); };
function playSound(kind) {
  if (!settings.sounds) return;
  const ctx = audioCtx();
  if (!ctx || ctx.state !== 'running') return;
  const notes = { join: [523, 784], leave: [659, 440], message: [880] }[kind] || [660];
  notes.forEach((f, i) => {
    const t = ctx.currentTime + i * 0.12;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.3);
  });
}

/* ---------------- atalhos de teclado ---------------- */
document.addEventListener('keydown', (e) => {
  if (!state.inCall || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  const k = e.key.toLowerCase();
  if (AudioTools.isPttKey(e)) return; // tratado em audio-tools.js
  if (AudioTools.isMuteKey(e)) toggleMic();
  else if (k === 'v') toggleCam();
  else if (k === 's' && !$('#btn-share').hidden) askShare();
  else if (k === 'c') $('#btn-panel').click();
  else if (/^[1-6]$/.test(k)) sendReaction(EMOJIS[Number(k) - 1]);
  else return;
  e.preventDefault();
});

