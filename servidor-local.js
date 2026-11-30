// Liga o CineCall no seu computador: npm start  ->  http://localhost:3000
const server = require('./lib/app');
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`CineCall rodando em http://localhost:${PORT}`));
