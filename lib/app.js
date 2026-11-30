// CineCall — servidor: salas, sinalização WebRTC, chat, YouTube sincronizado com fila,
// reações, dono da sala, senha e sincronização da extensão (Netflix, Prime, Disney+…)
//
// Este arquivo cria o servidor e o exporta:
//  - no seu computador, servidor-local.js liga ele na porta 3000 (npm start)
//  - na Vercel, api/server.js entrega ele como uma função
// As rotas do servidor ficam sob /api/server (ex.: /api/server/socket.io, /api/server/config).
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const MAX_PER_ROOM = Number(process.env.MAX_PER_ROOM) || 6; // conexão em malha: até ~6 pessoas
const REACTIONS = ['😂', '😮', '😍', '🔥', '👏', '😱'];
// Quando a conexão com o servidor cai (na Vercel isso acontece a cada ~5 min), a pessoa
// continua na sala por este tempo esperando reconectar, sem ninguém ver ela "sair".
const RESUME_GRACE_MS = 20000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true }, transports: ['websocket'] });

// Aceita os caminhos com ou sem o prefixo /api/server (a Vercel entrega a função nesse endereço)
const stripPrefix = (req) => { req.url = req.url.replace(/^\/api\/server(?=\/|\?|$)/, '') || '/'; };
server.prependListener('request', stripPrefix);
server.prependListener('upgrade', stripPrefix);

// Cabeçalhos básicos de segurança
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',               // o navegador não "adivinha" o tipo dos arquivos
    'X-Frame-Options': 'DENY',                          // outro site não pode embutir o CineCall (evita golpes de clique)
    'Referrer-Policy': 'strict-origin-when-cross-origin', // não vaza o link da sala para outros sites
    'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
  });
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

// Servidores ICE (STUN/TURN). O TURN é o "retransmissor" usado quando a rede bloqueia a
// conexão direta entre os navegadores (comum com celular + PC no mesmo Wi-Fi, 4G, redes de empresa).
// Configure UMA das opções por variáveis de ambiente:
//  - Cloudflare (1.000 GB grátis/mês): CLOUDFLARE_TURN_KEY_ID e CLOUDFLARE_TURN_API_TOKEN
//  - Metered/Open Relay (20 GB grátis/mês): METERED_TURN_URL (o link de credenciais do painel deles)
//  - Qualquer servidor TURN: TURN_URL, TURN_USERNAME, TURN_CREDENTIAL
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
let turnCache = { servers: null, until: 0 };

async function turnServers() {
  if (turnCache.servers && Date.now() < turnCache.until) return turnCache.servers;
  let servers = [];
  try {
    if (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${process.env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error('Cloudflare TURN respondeu ' + res.status);
      const data = await res.json();
      servers = (data.iceServers ? [].concat(data.iceServers) : []).map((s) => ({
        ...s,
        // navegadores bloqueiam a porta 53; tira esses endereços
        urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
      }));
    } else if (process.env.METERED_TURN_URL) {
      const res = await fetch(process.env.METERED_TURN_URL, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error('Metered TURN respondeu ' + res.status);
      servers = await res.json();
    } else if (process.env.TURN_URL) {
      servers = [{
        urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      }];
    }
  } catch (err) {
    console.error('Não foi possível obter o servidor TURN:', err.message);
    servers = [];
  }
  turnCache = { servers, until: Date.now() + (servers.length ? 6 * 3600 * 1000 : 60 * 1000) };
  return servers;
}

// Prévia da sala na tela de entrada: quem já está lá (sem nomes se a sala tiver senha)
app.get('/room/:id', (req, res) => {
  const r = rooms.get(cleanRoom(req.params.id));
  const active = r ? [...r.peers.values()].filter((p) => !p.away) : [];
  if (!active.length) return res.json({ exists: false });
  res.json({
    exists: true, count: active.length, hasPassword: !!r.password, waitingRoom: r.waitingRoom,
    names: r.password ? [] : active.slice(0, 6).map((p) => p.name),
  });
});
app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/config', async (req, res) => {
  const turn = await turnServers();
  res.json({ iceServers: [...STUN, ...turn], turn: turn.length > 0 });
});

/* ---------------- estado das salas ---------------- */
// roomId -> {
//   peers: Map<socketId, {name, media, clientId, joinedAt}>,
//   owner, password, controlMode ('all' | 'owner'), banned: Set<clientId>,
//   yt: {videoId, title, playing, time, at, seq} | null, ytSeq, queue: [{id, videoId, title, by}],
//   stream: {url, title, service, playing, time, at, by} | null   (extensão)
// }
const rooms = new Map();

const cleanRoom = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
const cleanName = (s) => String(s || '').trim().slice(0, 30) || 'Convidado';
const cleanText = (s, n) => String(s || '').trim().slice(0, n);
const cleanMedia = (m = {}) => ({ mic: !!m.mic, cam: !!m.cam, sharing: !!m.sharing, streamId: cleanText(m.streamId, 100) });

function getRoom(id) {
  let r = rooms.get(id);
  if (!r) {
    r = {
      peers: new Map(), extCount: 0, owner: null, password: null, controlMode: 'all', banned: new Set(),
      yt: null, ytSeq: 0, queue: [], stream: null,
      ytBuffering: new Set(), waitTimer: null,          // "esperar todo mundo carregar" (YouTube)
      waitingRoom: false, pending: new Map(), admitTokens: new Set(), // sala de espera
      poll: null,                                        // enquete
      subtitle: null,                                    // legenda do vídeo do computador
    };
    rooms.set(id, r);
  }
  return r;
}
function maybeDeleteRoom(id) {
  const r = rooms.get(id);
  if (r && r.peers.size === 0 && r.extCount === 0) rooms.delete(id);
}

function ytSnapshot(yt) {
  if (!yt) return null;
  const time = yt.playing ? yt.time + (Date.now() - yt.at) / 1000 : yt.time;
  return { videoId: yt.videoId, title: yt.title, playing: yt.playing, time, seq: yt.seq, waiting: !!yt.waiting };
}
function streamSnapshot(st) {
  if (!st) return null;
  const time = st.playing ? st.time + (Date.now() - st.at) / 1000 : st.time;
  return { url: st.url, title: st.title, service: st.service, playing: st.playing, time, by: st.by };
}
// Só o dono recebe a senha atual (para poder ver e alterar)
function sendPassword(r) {
  if (r.owner) io.to(r.owner).emit('room-password', r.password || '');
}
function roomState(r) {
  return { owner: r.owner, controlMode: r.controlMode, hasPassword: !!r.password, waitingRoom: r.waitingRoom };
}
// O dono recebe a lista de quem está pedindo para entrar
function sendPending(r) {
  if (r.owner) io.to(r.owner).emit('pending', [...r.pending].map(([id, p]) => ({ id, name: p.name })));
}
function sendOwnerInfo(r) { sendPassword(r); sendPending(r); }
function admit(r, pendingId) {
  const token = crypto.randomUUID();
  r.admitTokens.add(token);
  r.pending.delete(pendingId);
  io.to(pendingId).emit('admitted', { token });
}

/* ----- enquete ----- */
function pollSnapshot(poll, clientId) {
  if (!poll) return null;
  const mine = poll.options.findIndex((o) => o.votes.has(clientId));
  return {
    id: poll.id, question: poll.question, by: poll.by, byId: poll.byId, closed: poll.closed, mine,
    options: poll.options.map((o) => ({ text: o.text, count: o.votes.size })),
    total: poll.options.reduce((n, o) => n + o.votes.size, 0),
  };
}
function broadcastPoll(r) {
  for (const [sid, p] of r.peers) io.to(sid).emit('poll', pollSnapshot(r.poll, p.clientId));
}

/* ----- YouTube: esperar quem está carregando ----- */
function resumeAfterWait(roomId, r) {
  clearTimeout(r.waitTimer);
  r.ytBuffering.clear();
  if (!r.yt || !r.yt.waiting) return;
  r.yt = { ...r.yt, playing: true, at: Date.now(), waiting: false };
  io.to(roomId).emit('yt', { state: ytSnapshot(r.yt), action: 'resume', by: '', from: null });
}
function checkAccess(r, payload) {
  if (r.password && String(payload.password || '') !== r.password) {
    return payload.password ? { error: 'A senha da sala está errada.', code: 'password-wrong' } : { error: 'Essa sala tem senha.', code: 'password-required' };
  }
  if (payload.clientId && r.banned.has(String(payload.clientId))) return { error: 'Você foi removido dessa sala pelo dono.', code: 'banned' };
  return null;
}

// Título do vídeo do YouTube (sem chave de API). Se falhar, usa um nome genérico.
async function youtubeTitle(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (res.ok) return cleanText((await res.json()).title, 150) || 'Vídeo do YouTube';
  } catch {}
  return 'Vídeo do YouTube';
}

function broadcastYt(roomId, r, action, byName, fromId) {
  io.to(roomId).emit('yt', { state: ytSnapshot(r.yt), action, by: byName, from: fromId });
}
function broadcastQueue(roomId, r) {
  io.to(roomId).emit('queue', r.queue);
}
function playItem(r, item) {
  clearTimeout(r.waitTimer);
  r.ytBuffering.clear();
  r.yt = { videoId: item.videoId, title: item.title, playing: true, time: 0, at: Date.now(), seq: ++r.ytSeq };
}

function removePeer(roomId, id) {
  const r = rooms.get(roomId);
  if (!r || !r.peers.has(id)) return;
  clearTimeout(r.peers.get(id).awayTimer);
  r.peers.delete(id);
  io.to(roomId).emit('peer-left', { id });
  if (r.owner === id) { // passa o posto para quem está há mais tempo na sala
    const next = [...r.peers].filter(([, p]) => !p.away).sort((a, b) => a[1].joinedAt - b[1].joinedAt)[0]
      || [...r.peers].sort((a, b) => a[1].joinedAt - b[1].joinedAt)[0];
    r.owner = next ? next[0] : null;
    if (next) { io.to(roomId).emit('room-state', roomState(r)); sendOwnerInfo(r); }
  }
  maybeDeleteRoom(roomId);
}

/* ---------------- conexões ---------------- */
io.on('connection', (socket) => {
  let roomId = null;
  let pendingRoom = null; // esperando aprovação na sala de espera
  let isExt = false;
  let extName = '';
  const room = () => rooms.get(roomId);
  const me = () => room()?.peers.get(socket.id);
  const canControl = (r) => r.controlMode === 'all' || r.owner === socket.id;
  const deny = () => socket.emit('denied', 'Só o dono da sala controla os vídeos agora.');

  /* ----- entrar pelo site ----- */
  socket.on('join', (payload = {}, ack = () => {}) => {
    if (roomId) return ack({ error: 'Já está em uma sala' });
    const id = cleanRoom(payload.room);
    if (!id) return ack({ error: 'Nome de sala inválido' });

    // Reconexão: devolve o lugar na sala para quem caiu há pouco
    const old = rooms.get(id)?.peers.get(String(payload.resume || ''));
    if (old && old.away && old.clientId && old.clientId === cleanText(payload.clientId, 64)) {
      const r = rooms.get(id);
      const oldId = String(payload.resume);
      clearTimeout(old.awayTimer);
      delete old.away;
      delete old.awayTimer;
      old.media = cleanMedia(payload.media);
      old.prevIds = [...(old.prevIds || []), oldId].slice(-10); // ids antigos, para os outros acharem a mesma conexão
      r.peers.delete(oldId);
      r.peers.set(socket.id, old);
      if (r.owner === oldId) r.owner = socket.id;
      if (r.poll?.byId === oldId) r.poll.byId = socket.id;
      if (r.subtitle?.id === oldId) r.subtitle.id = socket.id;
      roomId = id;
      socket.join(id);
      socket.to(id).emit('peer-resumed', { oldId, newId: socket.id, prev: old.prevIds, name: old.name, media: old.media });
      // inclui quem também está reconectando, para não derrubar a conexão de vídeo com essa pessoa
      const peers = [...r.peers].filter(([pid]) => pid !== socket.id).map(([pid, p]) => ({ id: pid, prev: p.prevIds || [], away: !!p.away, name: p.name, media: p.media }));
      ack({ id: socket.id, resumed: true, peers, yt: ytSnapshot(r.yt), queue: r.queue, stream: streamSnapshot(r.stream), poll: pollSnapshot(r.poll, old.clientId), subtitle: r.subtitle, ...roomState(r) });
      io.to(id).emit('room-state', roomState(r));
      sendOwnerInfo(r);
      return;
    }

    const existed = rooms.has(id);
    const r = getRoom(id);
    if (existed) {
      const problem = checkAccess(r, payload);
      if (problem) { maybeDeleteRoom(id); return ack(problem); }
    } else {
      const pw = cleanText(payload.password, 50);
      if (pw) r.password = pw; // quem cria a sala define a senha
    }
    if (r.peers.size >= MAX_PER_ROOM) return ack({ error: `Sala cheia (máximo ${MAX_PER_ROOM} pessoas)` });

    // Sala de espera: quem chega pede para entrar e o dono aprova
    if (existed && r.waitingRoom && r.peers.size > 0 && !r.admitTokens.delete(String(payload.admitToken || ''))) {
      if (pendingRoom && pendingRoom !== id) rooms.get(pendingRoom)?.pending.delete(socket.id);
      pendingRoom = id;
      r.pending.set(socket.id, { name: cleanName(payload.name) });
      sendPending(r);
      return ack({ waiting: true });
    }
    if (pendingRoom) { rooms.get(pendingRoom)?.pending.delete(socket.id); pendingRoom = null; }

    roomId = id;
    const name = cleanName(payload.name);
    const peers = [...r.peers].filter(([, p]) => !p.away).map(([pid, p]) => ({ id: pid, name: p.name, media: p.media }));
    r.peers.set(socket.id, { name, media: cleanMedia(payload.media), clientId: cleanText(payload.clientId, 64), joinedAt: Date.now() });
    if (!r.owner || !r.peers.has(r.owner)) r.owner = socket.id;
    socket.join(id);
    socket.to(id).emit('peer-joined', { id: socket.id, name, media: r.peers.get(socket.id).media });
    ack({ id: socket.id, peers, yt: ytSnapshot(r.yt), queue: r.queue, stream: streamSnapshot(r.stream), poll: pollSnapshot(r.poll, cleanText(payload.clientId, 64)), subtitle: r.subtitle, ...roomState(r) });
    io.to(id).emit('room-state', roomState(r));
    sendOwnerInfo(r);
  });

  // Repassa ofertas/respostas/candidatos WebRTC entre dois participantes da mesma sala
  socket.on('signal', ({ to, data } = {}) => {
    const r = room();
    if (!r || !r.peers.has(socket.id) || !r.peers.has(to)) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('media', (m) => {
    const p = me();
    if (!p) return;
    p.media = cleanMedia(m);
    socket.to(roomId).emit('peer-media', { id: socket.id, media: p.media });
    const r = room();
    if (!p.media.sharing && r.subtitle?.id === socket.id) { r.subtitle = null; io.to(roomId).emit('subtitle', null); }
  });

  // "Fulano está digitando…"
  let lastTyping = 0;
  socket.on('typing', () => {
    const p = me();
    const now = Date.now();
    if (!p || now - lastTyping < 1000) return;
    lastTyping = now;
    socket.to(roomId).emit('typing', { id: socket.id, name: p.name });
  });

  // Legenda do vídeo do computador: quem transmite manda o texto da fala atual
  socket.on('subtitle', (text) => {
    const p = me();
    if (!p || !p.media.sharing) return;
    const r = room();
    text = String(text || '').slice(0, 400);
    r.subtitle = text ? { id: socket.id, text } : null;
    socket.to(roomId).emit('subtitle', r.subtitle);
  });

  /* ----- enquete ----- */
  socket.on('poll-create', ({ question, options } = {}) => {
    const p = me();
    const r = room();
    if (!p) return;
    if (r.poll && !r.poll.closed && r.poll.byId !== socket.id && r.owner !== socket.id) {
      return socket.emit('denied', 'Já tem uma enquete aberta. Espere ela ser encerrada.');
    }
    question = cleanText(question, 120);
    options = (Array.isArray(options) ? options : []).map((o) => cleanText(o, 60)).filter(Boolean).slice(0, 6);
    if (!question || options.length < 2) return;
    r.poll = { id: crypto.randomUUID(), question, options: options.map((text) => ({ text, votes: new Set() })), by: p.name, byId: socket.id, closed: false };
    broadcastPoll(r);
    io.to(roomId).emit('poll-new', { by: p.name, question });
  });
  socket.on('poll-vote', ({ id, option } = {}) => {
    const p = me();
    const r = room();
    if (!p || !r.poll || r.poll.closed || r.poll.id !== id) return;
    const idx = Number(option);
    if (!(idx >= 0 && idx < r.poll.options.length)) return;
    const already = r.poll.options[idx].votes.has(p.clientId);
    r.poll.options.forEach((o) => o.votes.delete(p.clientId));
    if (!already) r.poll.options[idx].votes.add(p.clientId); // tocar de novo no mesmo voto tira o voto
    broadcastPoll(r);
  });
  socket.on('poll-close', ({ id, remove } = {}) => {
    const r = room();
    if (!me() || !r.poll || r.poll.id !== id) return;
    if (r.poll.byId !== socket.id && r.owner !== socket.id) return;
    if (remove) r.poll = null;
    else r.poll.closed = true;
    broadcastPoll(r);
  });

  /* ----- YouTube: alguém está carregando ----- */
  socket.on('yt-buffer', ({ seq, on } = {}) => {
    const p = me();
    const r = room();
    if (!p || !r.yt || r.yt.seq !== seq) return;
    if (on) {
      r.ytBuffering.add(socket.id);
      if (r.yt.playing) {
        const snap = ytSnapshot(r.yt);
        r.yt = { ...r.yt, playing: false, time: snap.time, at: Date.now(), waiting: true };
        io.to(roomId).emit('yt', { state: ytSnapshot(r.yt), action: 'wait', by: p.name, from: socket.id });
        clearTimeout(r.waitTimer);
        r.waitTimer = setTimeout(() => resumeAfterWait(roomId, r), 12000); // não espera para sempre
      }
    } else {
      r.ytBuffering.delete(socket.id);
      if (r.ytBuffering.size === 0 && r.yt.waiting) resumeAfterWait(roomId, r);
    }
  });

  // Limite contra spam: no máximo 8 mensagens a cada 10 segundos por pessoa
  let chatTimes = [];
  socket.on('chat', (text) => {
    const p = me();
    text = cleanText(text, 500);
    if (!p || !text) return;
    const now = Date.now();
    chatTimes = chatTimes.filter((t) => now - t < 10000);
    if (chatTimes.length >= 8) return socket.emit('denied', 'Calma! Você mandou muitas mensagens seguidas. Espere alguns segundos.');
    chatTimes.push(now);
    io.to(roomId).emit('chat', { id: socket.id, name: p.name, text, ts: Date.now() });
  });

  // Reações (emojis flutuando), com limite para ninguém lotar a tela
  let reactTimes = [];
  socket.on('react', (emoji) => {
    const p = me();
    if (!p || !REACTIONS.includes(emoji)) return;
    const now = Date.now();
    reactTimes = reactTimes.filter((t) => now - t < 3000);
    if (reactTimes.length >= 8) return;
    reactTimes.push(now);
    io.to(roomId).emit('react', { id: socket.id, name: p.name, emoji });
  });

  /* ----- YouTube: estado compartilhado + fila ----- */
  socket.on('yt', async (msg = {}) => {
    const r = room();
    const p = me();
    if (!p) return;
    const time = Math.max(0, Number(msg.time) || 0);
    const now = Date.now();

    if (msg.action === 'ended') { // alguém chegou ao fim do vídeo: passa para o próximo da fila
      if (!r.yt || r.yt.seq !== msg.seq) return;
      const next = r.queue.shift();
      if (next) playItem(r, next);
      else r.yt = { ...r.yt, playing: false, time, at: now };
      broadcastYt(roomId, r, next ? 'next' : 'pause', p.name, null);
      if (next) broadcastQueue(roomId, r);
      return;
    }
    if (!canControl(r)) return deny();
    switch (msg.action) {
      case 'load': {
        const videoId = String(msg.videoId || '');
        if (!/^[\w-]{11}$/.test(videoId)) return;
        const seq = ++r.ytSeq;
        clearTimeout(r.waitTimer);
        r.ytBuffering.clear();
        r.yt = { videoId, title: 'Vídeo do YouTube', playing: true, time: 0, at: now, seq };
        broadcastYt(roomId, r, 'load', p.name, socket.id);
        const title = await youtubeTitle(videoId);
        if (r.yt && r.yt.seq === seq) { r.yt.title = title; io.to(roomId).emit('yt-title', { seq, title }); }
        return;
      }
      case 'play': if (!r.yt) return; clearTimeout(r.waitTimer); r.ytBuffering.clear(); r.yt = { ...r.yt, playing: true, time, at: now, waiting: false }; break;
      case 'pause': if (!r.yt) return; clearTimeout(r.waitTimer); r.ytBuffering.clear(); r.yt = { ...r.yt, playing: false, time, at: now, waiting: false }; break;
      case 'next': {
        const next = r.queue.shift();
        if (!next) return;
        playItem(r, next);
        broadcastQueue(roomId, r);
        break;
      }
      case 'stop': r.yt = null; break;
      default: return;
    }
    broadcastYt(roomId, r, msg.action, p.name, socket.id);
  });

  socket.on('queue-add', async (videoId) => {
    const r = room();
    const p = me();
    videoId = String(videoId || '');
    if (!p || !/^[\w-]{11}$/.test(videoId) || r.queue.length >= 50) return;
    const item = { id: crypto.randomUUID(), videoId, title: await youtubeTitle(videoId), by: p.name };
    if (!rooms.has(roomId)) return;
    if (!r.yt) { // nada tocando: começa direto
      playItem(r, item);
      broadcastYt(roomId, r, 'load', p.name, socket.id);
    } else {
      r.queue.push(item);
      broadcastQueue(roomId, r);
      io.to(roomId).emit('queue-added', { by: p.name, title: item.title });
    }
  });

  socket.on('queue-remove', (itemId) => {
    const r = room();
    if (!me()) return;
    if (!canControl(r)) return deny();
    r.queue = r.queue.filter((i) => i.id !== itemId);
    broadcastQueue(roomId, r);
  });

  /* ----- poderes do dono da sala ----- */
  socket.on('admin', ({ action, target, value } = {}) => {
    const r = room();
    if (!r || r.owner !== socket.id) return;
    const t = r.peers.get(target);
    switch (action) {
      case 'mute':
        if (t) io.to(target).emit('force-mute', { by: me().name });
        break;
      case 'kick':
        if (!t || target === socket.id) return;
        if (t.clientId) r.banned.add(t.clientId);
        io.to(target).emit('kicked', { by: me().name });
        setTimeout(() => io.sockets.sockets.get(target)?.disconnect(true), 300);
        break;
      case 'owner':
        if (!t) return;
        r.owner = target;
        io.to(roomId).emit('room-state', roomState(r));
        sendOwnerInfo(r);
        break;
      case 'control':
        r.controlMode = value === 'owner' ? 'owner' : 'all';
        io.to(roomId).emit('room-state', roomState(r));
        break;
      case 'waiting':
        r.waitingRoom = !!value;
        if (!r.waitingRoom) for (const pid of [...r.pending.keys()]) admit(r, pid); // desligou: entra todo mundo que estava esperando
        io.to(roomId).emit('room-state', roomState(r));
        sendPending(r);
        break;
      case 'admit':
        if (r.pending.has(target)) { admit(r, target); sendPending(r); }
        break;
      case 'deny':
        if (r.pending.has(target)) { r.pending.delete(target); io.to(target).emit('entry-denied'); sendPending(r); }
        break;
      case 'password':
        r.password = cleanText(value, 50) || null;
        io.to(roomId).emit('room-state', roomState(r));
        sendOwnerInfo(r);
        break;
    }
  });

  /* ----- extensão (Netflix, Prime, Disney+…) ----- */
  socket.on('ext-join', (payload = {}, ack = () => {}) => {
    if (roomId) return ack({ error: 'Já conectado' });
    const id = cleanRoom(payload.room);
    if (!id) return ack({ error: 'Nome de sala inválido' });
    if (!rooms.has(id)) return ack({ error: 'Essa sala não está aberta. Entre nela pelo site primeiro.' });
    const r = getRoom(id);
    const problem = checkAccess(r, payload);
    if (problem) return ack(problem);
    roomId = id;
    isExt = true;
    extName = cleanName(payload.name);
    r.extCount++;
    socket.join('ext:' + id);
    ack({ ok: true, stream: streamSnapshot(r.stream), people: r.peers.size });
    io.to('ext:' + id).emit('ext-count', r.extCount);
  });

  socket.on('ext-sync', (msg = {}) => {
    const r = room();
    if (!isExt || !r) return;
    const owner = r.peers.get(r.owner);
    if (r.controlMode === 'owner' && owner && owner.name !== extName) {
      return socket.emit('ext-denied', 'Só o dono da sala controla o vídeo agora.');
    }
    const time = Math.max(0, Number(msg.time) || 0);
    const now = Date.now();
    if (msg.action === 'open') {
      r.stream = {
        url: cleanText(msg.url, 500), title: cleanText(msg.title, 150) || 'Título sem nome',
        service: cleanText(msg.service, 30), playing: !!msg.playing, time, at: now, by: extName,
      };
    } else if (r.stream && (msg.action === 'play' || msg.action === 'pause')) {
      r.stream = { ...r.stream, playing: msg.action === 'play', time, at: now };
    } else return;
    socket.to('ext:' + roomId).emit('ext-state', { state: streamSnapshot(r.stream), action: msg.action, by: extName });
    io.to(roomId).emit('stream', { state: streamSnapshot(r.stream), action: msg.action, by: extName });
  });

  socket.on('disconnect', (reason) => {
    if (pendingRoom) {
      const pr = rooms.get(pendingRoom);
      if (pr) { pr.pending.delete(socket.id); sendPending(pr); }
    }
    const rb = room();
    if (rb && rb.ytBuffering.delete(socket.id) && rb.ytBuffering.size === 0 && rb.yt?.waiting) resumeAfterWait(roomId, rb);
    const r = room();
    if (!r) return;
    if (isExt) {
      r.extCount = Math.max(0, r.extCount - 1);
      io.to('ext:' + roomId).emit('ext-count', r.extCount);
      return maybeDeleteRoom(roomId);
    }
    const p = r.peers.get(socket.id);
    if (!p) return;
    const leftOnPurpose = reason === 'client namespace disconnect' || reason === 'server namespace disconnect';
    if (leftOnPurpose) return removePeer(roomId, socket.id);
    // Caiu sem querer: espera um pouco pela reconexão antes de tirar da sala
    p.away = true;
    p.awayTimer = setTimeout(() => removePeer(roomId, socket.id), RESUME_GRACE_MS);
  });
});

module.exports = server;
