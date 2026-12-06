// CineCall — partes "sociais" do servidor: perfil, mídia do chat (imagens e áudios),
// mensagens com resposta/reações/fixadas e cards de links (YouTube, IMDb, Letterboxd).
//
// Nada disso é gravado em disco: tudo vive na memória da sala e some quando ela esvazia.
const crypto = require('crypto');

/* ---------------- limites ---------------- */
const MB = 1024 * 1024;
const LIMITS = {
  roomMedia: 40 * MB,     // mídia do chat por sala (as mais antigas saem primeiro)
  globalMedia: 150 * MB,  // mídia somando todas as salas (o plano grátis do Render tem 512 MB de RAM)
  history: 200,           // mensagens guardadas por sala (as fixadas não saem)
  maxPinned: 20,
  bytes: { image: 1.2 * MB, gif: 2 * MB, avatar: 1 * MB, banner: 2 * MB, voice: 0.7 * MB },
};

const FRAMES = ['none', 'neon', 'pelicula', 'dourada', 'pixel'];
const BADGES = ['cinefilo', 'noturno', 'maratonista', 'pipoqueiro', 'critico', 'gamer'];
const QUICK_REACTIONS = ['👍', '😂', '❤️', '😮', '😢', '🔥', '👏', '🍿'];

const cleanText = (s, n) => String(s ?? '').trim().slice(0, n);
const oneEmoji = (s) => {
  s = String(s || '').trim();
  return s && [...s].length <= 4 && s.length <= 16 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s) ? s : '';
};

/* ---------------- tipos de arquivo ---------------- */
// Confere o conteúdo de verdade (não confia no tipo que o navegador diz): só imagem e áudio comuns.
// SVG fica de fora de propósito, porque pode carregar código.
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const s = (a, b) => buf.toString('latin1', a, b);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && s(1, 4) === 'PNG') return 'image/png';
  if (s(0, 4) === 'GIF8') return 'image/gif';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'image/webp';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'audio/webm';
  if (s(0, 4) === 'OggS') return 'audio/ogg';
  if (s(4, 8) === 'ftyp') return 'audio/mp4';
  return null;
}
const isImage = (m) => /^image\//.test(m);
const isAudio = (m) => /^audio\//.test(m);

/* ---------------- mídia guardada na sala ---------------- */
let globalBytes = 0;

function newId(prefix) { return prefix + crypto.randomBytes(12).toString('base64url'); }

// kind: image | avatar | banner | voice
function storeAsset(r, { kind, buf, cid, meta = {} }) {
  const mime = sniff(buf);
  if (!mime) return { error: 'Esse arquivo não é uma imagem ou um áudio aceito.' };
  if (kind === 'voice' ? !isAudio(mime) : !isImage(mime)) return { error: 'Tipo de arquivo errado para isso.' };
  const limit = kind === 'voice' ? LIMITS.bytes.voice
    : kind === 'avatar' ? LIMITS.bytes.avatar
    : kind === 'banner' ? LIMITS.bytes.banner
    : mime === 'image/gif' ? LIMITS.bytes.gif : LIMITS.bytes.image;
  if (buf.length > limit) return { error: `Arquivo grande demais (máximo ${(limit / MB).toFixed(1).replace('.', ',')} MB).` };
  if (globalBytes + buf.length > LIMITS.globalMedia) return { error: 'O servidor está com muita mídia agora. Tente de novo em alguns minutos.' };

  // Foto e banner de perfil: só fica a mais recente de cada pessoa
  if (kind === 'avatar' || kind === 'banner') {
    for (const [id, a] of r.assets) if (a.kind === kind && a.cid === cid) deleteAsset(r, id);
  }
  const id = newId(kind === 'voice' ? 'v_' : 'a_');
  r.assets.set(id, { buf, mime, kind, cid, bytes: buf.length, ts: Date.now(), w: meta.w, h: meta.h });
  r.assetBytes += buf.length;
  globalBytes += buf.length;
  const evicted = kind === 'avatar' || kind === 'banner' ? [] : evictOld(r);
  return { id, mime, bytes: buf.length, evicted };
}

function deleteAsset(r, id) {
  const a = r.assets.get(id);
  if (!a) return;
  r.assets.delete(id);
  r.assetBytes -= a.bytes;
  globalBytes -= a.bytes;
}

// Passou do limite da sala: apaga a mídia mais antiga do chat e devolve as mensagens afetadas
function evictOld(r) {
  const changed = [];
  if (r.assetBytes <= LIMITS.roomMedia) return changed;
  const chat = [...r.assets].filter(([, a]) => a.kind === 'image' || a.kind === 'voice').sort((x, y) => x[1].ts - y[1].ts);
  for (const [id] of chat) {
    if (r.assetBytes <= LIMITS.roomMedia) break;
    deleteAsset(r, id);
    for (const m of r.messages) if (m.media?.id === id) { m.media = { ...m.media, gone: true }; changed.push(m); }
  }
  return changed;
}

function dropRoomAssets(r) { for (const id of [...r.assets.keys()]) deleteAsset(r, id); }

// Quem saiu da sala: apaga foto e banner dele (a mídia que mandou no chat continua)
function dropProfileAssets(r, cid) {
  if (!cid || [...r.peers.values()].some((p) => p.clientId === cid)) return;
  for (const [id, a] of r.assets) if ((a.kind === 'avatar' || a.kind === 'banner') && a.cid === cid) deleteAsset(r, id);
}

// GET /asset/:room/:id — com suporte a pedaços (Range), que o Safari exige para tocar áudio
function serveAsset(req, res, r) {
  const a = r?.assets.get(String(req.params.id));
  if (!a) return res.status(404).end();
  res.set({
    'Content-Type': a.mime,
    'Cache-Control': 'private, max-age=86400, immutable',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Accept-Ranges': 'bytes',
  });
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : a.bytes - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : a.bytes - 1;
    start = Math.max(0, start);
    end = Math.min(a.bytes - 1, end);
    if (start > end) return res.status(416).set('Content-Range', `bytes */${a.bytes}`).end();
    res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${a.bytes}`, 'Content-Length': end - start + 1 });
    return res.end(a.buf.subarray(start, end + 1));
  }
  res.set('Content-Length', a.bytes);
  res.end(a.buf);
}

/* ---------------- perfil ---------------- */
// O selo "Host da Sala" não vem daqui: o servidor calcula quem é o dono e cada navegador mostra.
function cleanProfile(raw, r, cid) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const ownAsset = (id, kind) => {
    const a = r.assets.get(String(id || ''));
    return a && a.kind === kind && a.cid === cid ? String(id) : null;
  };
  const badges = [...new Set((Array.isArray(raw.badges) ? raw.badges : []).filter((b) => BADGES.includes(b)))].slice(0, 3);
  const st = raw.status && typeof raw.status === 'object' ? raw.status : {};
  return {
    bio: cleanText(raw.bio, 160).replace(/\n{3,}/g, '\n\n'),
    accent: /^#[0-9a-f]{6}$/i.test(raw.accent || '') ? raw.accent.toLowerCase() : null,
    avatarId: ownAsset(raw.avatarId, 'avatar'),
    bannerId: ownAsset(raw.bannerId, 'banner'),
    frame: FRAMES.includes(raw.frame) ? raw.frame : 'none',
    badges,
    status: { emoji: oneEmoji(st.emoji), text: cleanText(st.text, 60) },
  };
}

// Identificador público de cada pessoa na sala (o clientId fica só no servidor, porque ele
// serve para reconectar e para o banimento)
function pubOf(r, cid) {
  if (!r.pubs.has(cid)) r.pubs.set(cid, crypto.randomBytes(6).toString('hex'));
  return r.pubs.get(cid);
}

/* ---------------- mensagens ---------------- */
function serializeMsg(m) {
  const reactions = {};
  for (const [emoji, set] of m.reactions) if (set.size) reactions[emoji] = [...set];
  return { ...m, reactions };
}

function previewOf(m) {
  if (m.deleted) return 'Mensagem apagada';
  if (m.kind === 'image') return m.text ? '🖼️ ' + m.text.slice(0, 70) : '🖼️ Imagem';
  if (m.kind === 'sticker') return '⭐ Figurinha';
  if (m.kind === 'voice') return `🎙️ Áudio (${Math.round(m.media?.dur || 0)}s)`;
  return (m.text || '').slice(0, 90);
}

function pushMessage(r, msg) {
  r.messages.push(msg);
  // corta as antigas, mas mantém as fixadas
  while (r.messages.length > LIMITS.history) {
    const i = r.messages.findIndex((m) => !m.pinned);
    if (i < 0) break;
    const [old] = r.messages.splice(i, 1);
    if (old.media?.id) deleteAsset(r, old.media.id);
  }
}

/* ---------------- cards de links ---------------- */
// Só busca nesses sites: assim ninguém usa o servidor para acessar outros endereços.
const EMBED_HOSTS = {
  'youtube.com': 'youtube', 'www.youtube.com': 'youtube', 'm.youtube.com': 'youtube', 'music.youtube.com': 'youtube', 'youtu.be': 'youtube',
  'imdb.com': 'imdb', 'www.imdb.com': 'imdb', 'm.imdb.com': 'imdb',
  'letterboxd.com': 'letterboxd', 'www.letterboxd.com': 'letterboxd', 'boxd.it': 'letterboxd',
};
const embedCache = new Map(); // url -> { at, data }

function firstEmbedUrl(text) {
  for (const raw of String(text || '').match(/https?:\/\/[^\s<>"']+/g) || []) {
    try {
      const u = new URL(raw.replace(/[),.;!?]+$/, ''));
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        const type = EMBED_HOSTS[u.hostname.toLowerCase()];
        if (type) { u.protocol = 'https:'; return { url: u.toString(), type }; }
      }
    } catch {}
  }
  return null;
}

function youtubeId(u) {
  try {
    const url = new URL(u);
    let id = null;
    if (url.hostname === 'youtu.be') id = url.pathname.slice(1, 12);
    else if (url.searchParams.get('v')) id = url.searchParams.get('v').slice(0, 11);
    else { const m = url.pathname.match(/\/(embed|shorts|live|v)\/([\w-]{11})/); if (m) id = m[2]; }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}

const decodeHtml = (s) => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Lê as etiquetas og:/twitter: do HTML (aceita os atributos em qualquer ordem)
function parseMeta(html) {
  const out = {};
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const key = (tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const val = (tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || tag.match(/\bcontent\s*=\s*([^\s>]+)/i) || [])[1];
    if (key && val != null && !(key.toLowerCase() in out)) out[key.toLowerCase()] = decodeHtml(val);
  }
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1];
  if (title && !out['og:title']) out['og:title'] = decodeHtml(title).trim();
  return out;
}

async function fetchAllowed(url, opts = {}) {
  // segue até 3 redirecionamentos, mas só para os sites permitidos
  for (let hop = 0; hop < 4; hop++) {
    const host = new URL(url).hostname.toLowerCase();
    if (!EMBED_HOSTS[host] && !(opts.extraHosts || []).includes(host)) throw new Error('host fora da lista');
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CineCallBot/1.0; +https://cinecall.onrender.com)', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', Accept: opts.accept || 'text/html' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), url).toString(); continue; }
    if (!res.ok) throw new Error('status ' + res.status);
    // lê no máximo 600 KB
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (size < 600 * 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    reader.cancel().catch(() => {});
    return { url, text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') };
  }
  throw new Error('redirecionamentos demais');
}

const httpsUrl = (s) => (/^https:\/\/[^\s"'<>]{4,500}$/.test(s || '') ? s : null);

async function buildEmbed({ url, type }) {
  const cached = embedCache.get(url);
  if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.data;
  let data = null;
  if (type === 'youtube') {
    const id = youtubeId(url);
    if (!id) return null;
    data = { type, url, videoId: id, title: 'Vídeo do YouTube', sub: 'YouTube', image: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
    try {
      const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { signal: AbortSignal.timeout(3500) });
      if (res.ok) {
        const j = await res.json();
        data.title = cleanText(j.title, 150) || data.title;
        data.sub = cleanText(j.author_name, 80) ? `${cleanText(j.author_name, 80)} · YouTube` : 'YouTube';
      }
    } catch {}
  } else {
    let page;
    try { page = await fetchAllowed(url); } catch { page = null; }
    const meta = page ? parseMeta(page.text) : {};
    const site = type === 'imdb' ? 'IMDb' : 'Letterboxd';
    let title = cleanText(meta['og:title'] || meta['twitter:title'], 150)
      .replace(/\s*[-|–]\s*IMDb\s*$/i, '').replace(/\s*•\s*Letterboxd\s*$/i, '');
    let sub = site;
    const lbRating = parseFloat(meta['twitter:data2']);
    if (type === 'letterboxd' && lbRating > 0) sub = `${site} · ★ ${lbRating.toFixed(1).replace('.', ',')} de 5`;
    if (type === 'imdb') {
      const rating = (title.match(/⭐\s*([\d.,]+)/) || [])[1];
      title = title.replace(/\s*⭐.*$/, '').trim();
      if (rating) sub = `${site} · ⭐ ${rating}`;
    }
    // sem conseguir ler a página (alguns sites bloqueiam servidores), o card mostra só o link
    data = {
      type, url, title: title || (type === 'imdb' ? 'Título no IMDb' : 'Filme no Letterboxd'), sub,
      desc: cleanText(meta['og:description'] || meta.description, 200),
      image: httpsUrl(meta['og:image'] || meta['twitter:image']),
    };
  }
  embedCache.set(url, { at: Date.now(), data });
  if (embedCache.size > 500) embedCache.delete(embedCache.keys().next().value);
  return data;
}

module.exports = {
  LIMITS, FRAMES, BADGES, QUICK_REACTIONS, sniff, storeAsset, deleteAsset, dropRoomAssets, dropProfileAssets, serveAsset,
  cleanProfile, pubOf, serializeMsg, previewOf, pushMessage, firstEmbedUrl, buildEmbed, parseMeta, oneEmoji, newId,
  stats: () => ({ globalBytes }),
};
