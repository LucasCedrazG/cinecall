// Roda dentro da página da Netflix. A Netflix trava se o tempo do vídeo for alterado
// direto no elemento <video>, então usamos o próprio player dela para pular, tocar e pausar.
(() => {
  function player() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find((i) => i.startsWith('watch')) || ids[ids.length - 1];
      return vp.getVideoPlayerBySessionId(id);
    } catch {
      return null;
    }
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__cinecall !== true) return;
    const p = player();
    const v = document.querySelector('video');
    const { cmd, time } = e.data;
    if (cmd === 'seek') { if (p) p.seek(Math.round(time * 1000)); else if (v) v.currentTime = time; }
    else if (cmd === 'play') { if (p) p.play(); else v?.play(); }
    else if (cmd === 'pause') { if (p) p.pause(); else v?.pause(); }
  });
})();
