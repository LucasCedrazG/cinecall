# CineCall

Site de chamada em grupo para assistir junto.

**Chamada**
- Voz e vídeo, até 6 pessoas por sala
- Tela de prévia antes de entrar, para conferir câmera e microfone
- Ajustes (botão Ajustes): câmera, microfone, saída de áudio, qualidade (480p/720p/1080p) e prioridade do compartilhamento (fluidez ou nitidez)
- Volume por pessoa: passe o mouse no vídeo de alguém e clique no alto-falante. A voz e o áudio da tela têm volumes separados
- Indicador de fala: a borda do vídeo acende quando a pessoa fala
- Chat da sala

**Assistir junto (aba "Assistir")**
- **YouTube com fila:** "Exibir agora" troca o vídeo; "Pôr na fila" adiciona à lista. Quando um vídeo termina, o próximo começa para todos
- **Vídeo do computador:** escolha um arquivo (MP4 ou WebM) e ele é transmitido para a sala com som. Você controla o play
- **Compartilhar tela:** jogos, sites, apps (com áudio no Chrome e no Edge)
- **Netflix, Prime Video, Disney+, Max e Globoplay:** pela extensão CineCall Sync (veja abaixo)
- **Reações:** botão Reagir ou teclas 1 a 6. Os emojis sobem na tela de todo mundo

**Sala**
- **Dono da sala:** quem cria a sala é o dono (coroa no nome). Na aba "Pessoas" ele pode silenciar, remover alguém (a pessoa não consegue voltar enquanto a sala estiver aberta) e passar o posto. Se o dono sair, o posto passa para quem está há mais tempo na sala
- **Quem controla os vídeos:** "Todo mundo" ou "Só eu" (o dono)
- **Senha:** opcional, definida ao criar a sala ou depois, pelo dono, na aba "Pessoas". O link da sala não leva a senha: passe a senha para os seus amigos à parte
- **Sons de aviso** quando alguém entra, sai ou manda mensagem (dá para desligar nos Ajustes)
- **Atalhos:** M (microfone), V (câmera), S (compartilhar tela), C (chat), 1 a 6 (reações)

## Rodar no seu computador

Precisa do [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
npm install
npm start
```

Abra **http://localhost:3000**.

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

## Estrutura

```
lib/app.js          o servidor: salas, dono, senha, sinalização WebRTC, chat, YouTube e fila, reações, extensão
servidor-local.js   liga o servidor no seu computador (npm start)
api/server.js       entrega o servidor como função na Vercel
vercel.json         configuração da Vercel
public/             o site (index.html, app.js, style.css, fontes e bibliotecas)
extension/          código da extensão CineCall Sync
public/cinecall-extensao.zip   a extensão pronta para baixar pelo site
```
