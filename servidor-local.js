// Liga o CineCall no seu computador: npm start  ->  http://localhost:3000
const server = require('./lib/app');
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`CineCall rodando em http://localhost:${PORT}`));

// No Render (plano grátis), o site "dorme" após 15 min sem visitas e demora ~1 min para acordar.
// Uma visita automática a cada 10 min mantém ele acordado. (O Render define RENDER_EXTERNAL_URL sozinho.)
// Um serviço ligado o mês todo usa ~730 das 750 horas grátis mensais do Render.
const url = process.env.RENDER_EXTERNAL_URL || process.env.KEEP_AWAKE_URL;
if (url && process.env.KEEP_AWAKE !== 'off') {
  setInterval(() => {
    fetch(url.replace(/\/$/, '') + '/api/server/health').catch(() => {});
  }, 10 * 60 * 1000);
  console.log('Mantendo o site acordado (visita automática a cada 10 min).');
}
