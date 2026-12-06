// CineCall Sync — serviço em segundo plano.
// Mantém uma conexão com o servidor do CineCall para cada aba de streaming aberta
// e repassa as mensagens entre a aba e a sala.
importScripts('socket.io.min.js');

const tabs = new Map(); // port -> { socket, joined }

async function getConfig() {
  const { cfg } = await chrome.storage.local.get('cfg');
  return cfg || null;
}

function setStatus(status) {
  chrome.storage.local.set({ status: { ...status, at: Date.now() } });
}

function send(port, msg) {
  try { port.postMessage(msg); } catch {}
}

async function openSocket(port) {
  closeSocket(port);
  const cfg = await getConfig();
  if (!cfg || !cfg.enabled || !cfg.server || !cfg.room) {
    send(port, { type: 'status', status: { state: 'off' } });
    return;
  }
  const socket = io(cfg.server, { path: '/api/server/socket.io', transports: ['websocket'], reconnectionDelayMax: 5000 });
  const entry = { socket, joined: false };
  tabs.set(port, entry);

  socket.on('connect', () => {
    socket.emit('ext-join', { room: cfg.room, name: cfg.name, password: cfg.password }, (res) => {
      if (!res || res.error) {
        const status = { state: 'error', message: res?.error || 'Não foi possível entrar na sala.' };
        send(port, { type: 'status', status });
        setStatus(status);
        socket.disconnect();
        return;
      }
      entry.joined = true;
      const status = { state: 'connected', room: cfg.room, people: res.people };
      send(port, { type: 'joined', stream: res.stream, room: cfg.room });
      send(port, { type: 'status', status });
      setStatus(status);
    });
  });
  socket.on('connect_error', () => {
    const status = { state: 'error', message: 'Não foi possível falar com o servidor. Confira o link da sala e se o site está ligado.' };
    send(port, { type: 'status', status });
    setStatus(status);
  });
  socket.on('disconnect', () => { entry.joined = false; });
  socket.on('ext-state', (data) => send(port, { type: 'state', ...data }));
  socket.on('ext-count', (n) => send(port, { type: 'count', n }));
  socket.on('ext-denied', (msg) => send(port, { type: 'denied', msg }));
}

function closeSocket(port) {
  const entry = tabs.get(port);
  if (entry) entry.socket.disconnect();
  tabs.delete(port);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'cinecall') return;
  openSocket(port);
  port.onMessage.addListener((msg) => {
    const entry = tabs.get(port);
    if (msg.type === 'sync' && entry?.joined) entry.socket.emit('ext-sync', msg.data);
    if (msg.type === 'presence' && entry?.joined) entry.socket.emit('ext-presence', msg.data);
  });
  port.onDisconnect.addListener(() => closeSocket(port));
});

// Mudou a configuração no popup: reconecta todas as abas
chrome.storage.onChanged.addListener((changes) => {
  if (!changes.cfg) return;
  for (const port of [...tabs.keys()]) openSocket(port);
  if (!changes.cfg.newValue?.enabled) setStatus({ state: 'off' });
});
