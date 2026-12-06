# CineCall

**Chamada em grupo para assistir junto:** voz, vídeo, tela compartilhada e vídeos sincronizados, direto no navegador, sem instalar nada.

🔗 **Acesse:** [cinecall.onrender.com](https://cinecall.onrender.com)

![Sala do CineCall com um filme compartilhado, enquete e chat](docs/chamada.png)

<p align="center">
  <img src="docs/entrada.png" alt="Tela de entrada com prévia da câmera" width="62%">
  &nbsp;
  <img src="docs/celular.png" alt="CineCall no celular" width="22%">
</p>

## O que dá para fazer

**Chamada**
- Voz e vídeo entre até 6 pessoas, direto entre os navegadores (WebRTC)
- Prévia de câmera e microfone antes de entrar; escolha de dispositivos e qualidade (480p a 1080p)
- Volume por pessoa (voz e áudio da tela separados) e indicador de quem está falando
- Supressão de ruído com IA (RNNoise em WebAssembly, roda no navegador) e modo apertar para falar com tecla configurável
- Janela flutuante com as câmeras por cima de qualquer janela (Document Picture-in-Picture, Chrome e Edge)
- Reconexão automática sem derrubar a chamada

**Perfil**
- Foto e banner (aceitam GIF), cor de destaque, moldura do avatar, selos, status e bio
- A cor de destaque aparece no card, no nome do chat e no anel de quem está falando
- Card de perfil ao clicar em alguém: volume e silenciar só para você, fixar a câmera no palco, mencionar no chat
- Status automático "Assistindo X na Netflix" vindo da extensão

**Assistir junto**
- Compartilhamento de tela com áudio, em modo fluidez (720p), máxima qualidade (1080p) ou nitidez (texto)
- YouTube sincronizado com fila; se alguém travar para carregar, todos esperam
- Vídeo do computador transmitido para a sala, com legendas .srt/.vtt
- Extensão para Chrome/Edge que sincroniza Netflix, Prime Video, Disney+, Max e Globoplay, com cada pessoa na própria conta
- Modo cinema, tela cheia, janela flutuante (picture-in-picture) e reações com emojis

**Sala**
- Dono da sala: silenciar, remover, passar o posto, decidir quem controla os vídeos
- Senha opcional e sala de espera com aprovação do dono
- Chat com histórico para quem chega depois, respostas, reações com emoji, mensagens fixadas pelo dono e enquetes
- Imagens e GIFs (arrastar, colar com Ctrl+V ou botão +), comprimidas no navegador, com visualização ampliada
- Áudios curtos (segurar o botão do microfone), figurinhas favoritas e galeria com as mídias e links da sala
- Cards automáticos para links do YouTube (com "Exibir agora"), IMDb e Letterboxd
- "Está digitando…", sons de aviso e atalhos de teclado
- Funciona no celular: layout próprio em pé e deitado, chat em gaveta

## Como funciona

| Parte | Tecnologia |
|---|---|
| Chamada e tela | WebRTC em malha (cada navegador conecta direto com os outros), com *perfect negotiation*, H.264 e controle de banda por pessoa |
| Servidor | Node.js + Express + Socket.IO: só faz a "apresentação" entre os navegadores (sinalização), o chat e o estado da sala; o vídeo não passa por ele |
| Site | HTML, CSS e JavaScript puros, sem framework |
| Extensão | Chrome Manifest V3, sincroniza o player de cada serviço de streaming pela sala |
| Hospedagem | Render (também roda na Vercel) |

## Rodar no seu computador

Precisa do [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
npm install
npm start
```

Abra **http://localhost:3000**.

## Publicar no Render (recomendado)

1. Entre em [render.com](https://render.com) com o GitHub.
2. **New → Web Service**, escolha este repositório.
3. Build: `npm install` · Start: `npm start` · Plano: Free.

A cada `git push`, o Render publica a versão nova.

## Publicar na Vercel

O projeto já vem pronto para a Vercel (`vercel.json` + `api/server.js`).

1. Entre em [vercel.com](https://vercel.com) com a sua conta do GitHub.
2. **Add New… → Project**, escolha o repositório `cinecall` e clique em **Import**.
3. Não mude nada nas configurações e clique em **Deploy**.
4. No fim, a Vercel mostra o endereço do site (algo como `https://cinecall-xxxx.vercel.app`). É esse link que você manda para os amigos.

A cada `git push` no GitHub, a Vercel publica a versão nova sozinha.

**Como funciona na Vercel (e os limites):**
- O site (pasta `public`) é servido como arquivos estáticos; o servidor roda como uma função em `/api/server`.
- A conexão com o servidor cai a cada ~5 minutos (limite das funções da Vercel). O site reconecta sozinho e devolve o seu lugar na sala; a chamada de vídeo continua, porque ela vai direto entre os navegadores.
- A Vercel pode atender pessoas por cópias diferentes do servidor. Se isso acontecer, quem está na mesma sala pode não se encontrar, ou a fila/o dono da sala podem "zerar". Se isso começar a atrapalhar, a alternativa é hospedar no [Render](https://render.com) (*Web Service*, build `npm install`, start `npm start`), que mantém um servidor só.

## Render: site sempre acordado

No plano grátis do Render, o site "dorme" depois de 15 minutos sem visitas e leva cerca de 1 minuto para acordar. Quando roda no Render, o próprio servidor faz uma visita a si mesmo a cada 10 minutos para não dormir. Um serviço ligado o mês inteiro usa cerca de 730 das 750 horas grátis mensais do Render. Para desligar isso, crie a variável de ambiente `KEEP_AWAKE=off`.

## Usar com amigos sem publicar (túnel)

Com o servidor rodando no seu PC, em outra janela:
```bash
npx cloudflared tunnel --url http://localhost:3000
```
Mande o endereço `https://….trycloudflare.com` que aparecer. Ele funciona enquanto o seu PC estiver com as duas janelas abertas.

## Extensão CineCall Sync (Netflix, Prime, Disney+, Max, Globoplay)

Cada pessoa assiste na **própria conta**. A extensão sincroniza o play, o pause e o avanço entre todos da sala.

**Instalar (Chrome ou Edge), cada pessoa:**
1. No site, aba "Assistir", clique em **Baixar a extensão** e extraia o zip.
2. Abra `chrome://extensions` (no Edge: `edge://extensions`) e ligue o **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e escolha a pasta `cinecall-extensao`.
4. Fixe o ícone da extensão na barra (ícone de quebra-cabeça).

**Usar:**
1. Alguém precisa estar na sala pelo site (a extensão só entra em salas abertas).
2. Clique no ícone da extensão, cole o **link da sala** (o mesmo que o site copia), seu nome e a senha, se tiver. Clique em **Conectar**.
3. Abra (ou recarregue) a aba do serviço e abra o mesmo título que os outros. No canto da tela aparece o aviso do CineCall.
4. Quem der play, pausar ou avançar muda para todos. Se alguém abrir outro título, aparece o botão "Ir para esse título".

O link usado na extensão precisa ser o mesmo endereço que os amigos usam no site (o da Vercel ou o do túnel).

## Servidor TURN (se alguém ficar em "Conectando…")

Algumas redes bloqueiam a conexão direta entre os navegadores: celular e PC no mesmo Wi-Fi em certos roteadores, 4G de algumas operadoras, redes de empresa ou faculdade. Nesses casos o vídeo precisa passar por um servidor TURN. Em **Ajustes › Conexões de vídeo** dá para ver se o TURN está ativado e por onde cada conexão está passando.

**Opção recomendada: Cloudflare (1.000 GB grátis por mês)**
1. Crie uma conta grátis em [dash.cloudflare.com](https://dash.cloudflare.com).
2. No menu, abra **Realtime → TURN Server** e crie um servidor TURN (qualquer nome).
3. Copie o **Turn Token ID** e o **API Token** que aparecem.
4. Na hospedagem (Render: *Environment*; Vercel: *Settings → Environment Variables*), adicione:
   ```
   CLOUDFLARE_TURN_KEY_ID=<Turn Token ID>
   CLOUDFLARE_TURN_API_TOKEN=<API Token>
   ```
5. Salve e espere o site reiniciar.

**Outras opções**
- Metered / Open Relay (20 GB grátis por mês): crie a conta, copie o link de credenciais do painel e use `METERED_TURN_URL=<link>`.
- Qualquer servidor TURN (ex.: coturn): `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`.

Outras variáveis: `PORT` (padrão 3000), `MAX_PER_ROOM` (padrão 6).

## Limitações

- Netflix e afins continuam pretos no **compartilhamento de tela**; para eles, use a extensão.
- **Vídeo do computador:** o navegador precisa conseguir tocar o arquivo. MP4 com vídeo H.264 e WebM funcionam; MKV e AVI geralmente não.
- **Celular** entra na chamada, mas não compartilha tela nem usa a extensão.
- Alguns vídeos do YouTube bloqueiam a exibição fora do YouTube.
- A chamada é em malha: acima de ~6 pessoas, ou com internet fraca, pesa.

## Segurança e privacidade

- Nenhum vídeo, áudio ou mensagem é gravado em disco. A chamada vai direto entre os navegadores; o servidor guarda o estado das salas, o chat e a mídia do chat só na memória, e apaga tudo quando a sala esvazia.
- Mídia do chat: o servidor confere o conteúdo real de cada arquivo (só imagem e áudio comuns; SVG é recusado), limita o tamanho (até 40 MB por sala, os mais antigos saem primeiro) e entrega com endereço aleatório e cabeçalhos que impedem execução de código.
- Cards de links: o servidor só busca páginas do YouTube, IMDb e Letterboxd, inclusive ao seguir redirecionamentos.
- O perfil (foto, banner e figurinhas) fica salvo só no seu navegador; vai para a sala apenas enquanto você está nela.
- Todo texto vindo dos usuários é exibido como texto (sem risco de injeção de código), o chat tem limite contra spam e o servidor envia cabeçalhos básicos de segurança.
- Limitações conhecidas: o nome da sala funciona como "link de convite" (use senha ou sala de espera para salas privadas); remover alguém bloqueia aquele navegador, mas a pessoa pode voltar limpando os dados do navegador se a sala não tiver senha.

## Estrutura

```
lib/app.js          o servidor: salas, dono, senha, sinalização WebRTC, chat, YouTube e fila, reações, extensão
lib/social.js       perfil, mídia do chat, mensagens (respostas, reações, fixadas) e cards de links
servidor-local.js   liga o servidor no seu computador (npm start)
api/server.js       entrega o servidor como função na Vercel
vercel.json         configuração da Vercel
public/             o site: index.html, app.js (chamada), social.js (perfil e chat), audio-tools.js
                    (supressão de ruído, apertar para falar, janela flutuante), style.css, fontes e bibliotecas
extension/          código da extensão CineCall Sync
public/cinecall-extensao.zip   a extensão pronta para baixar pelo site
```

## Licença

[MIT](LICENSE): pode usar, estudar e modificar.

A supressão de ruído usa o [RNNoise](https://github.com/xiph/rnnoise) empacotado por [@sapphi-red/web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor) (MIT), em `public/vendor/rnnoise`.

Feito por [Lucas Cedraz](https://github.com/LucasCedrazG), com desenvolvimento assistido por IA (Claude).
