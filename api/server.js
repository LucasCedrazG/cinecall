// Ponto de entrada na Vercel: a função responde em /api/server (socket.io e /config).
// O site em si (pasta public) é servido pela Vercel como arquivos estáticos.
module.exports = require('../lib/app');
