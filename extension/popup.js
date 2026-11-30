const $ = (s) => document.querySelector(s);

// Aceita o link completo da sala (ex.: https://abc.trycloudflare.com/?sala=sessao)
function parseLink(text) {
  try {
    const u = new URL(text.trim());
    const room = (u.searchParams.get('sala') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!room) return null;
    return { server: u.origin, room };
  } catch {
    return null;
  }
}

function renderStatus(status, cfg) {
  const el = $('#status');
  el.className = 'status';
  const on = !!cfg?.enabled;
  $('#connect').hidden = on;
  $('#disconnect').hidden = !on;
  if (!on || !status || status.state === 'off') { el.textContent = 'Desconectado.'; return; }
  if (status.state === 'connected') {
    el.classList.add('ok');
    el.textContent = `Conectado à sala ${status.room}. Abra um título no serviço de streaming.`;
  } else if (status.state === 'error') {
    el.classList.add('erro');
    el.textContent = status.message;
  } else {
    el.textContent = 'Ligado. Abra (ou recarregue) a aba da Netflix, Prime, Disney+, Max ou Globoplay.';
  }
}

async function load() {
  const { cfg, status } = await chrome.storage.local.get(['cfg', 'status']);
  if (cfg) {
    $('#link').value = cfg.link || '';
    $('#name').value = cfg.name || '';
    $('#password').value = cfg.password || '';
  }
  renderStatus(cfg?.enabled ? status : null, cfg);
}

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const parsed = parseLink($('#link').value);
  if (!parsed) {
    $('#status').className = 'status erro';
    $('#status').textContent = 'Esse link não é de uma sala. Ele precisa ter "?sala=" no final, como o link que o site copia.';
    return;
  }
  const cfg = {
    link: $('#link').value.trim(),
    server: parsed.server,
    room: parsed.room,
    name: $('#name').value.trim().slice(0, 30),
    password: $('#password').value,
    enabled: true,
  };
  await chrome.storage.local.set({ cfg, status: { state: 'pending' } });
  renderStatus({ state: 'pending' }, cfg);
});

$('#disconnect').onclick = async () => {
  const { cfg } = await chrome.storage.local.get('cfg');
  await chrome.storage.local.set({ cfg: { ...cfg, enabled: false }, status: { state: 'off' } });
  renderStatus(null, { enabled: false });
};

chrome.storage.onChanged.addListener(async (changes) => {
  if (changes.status) {
    const { cfg } = await chrome.storage.local.get('cfg');
    renderStatus(changes.status.newValue, cfg);
  }
});

load();
