async function renderScriptForgeTab() {
  const main = document.getElementById('main');
  let url = 'http://' + location.hostname + ':7432/';
  try {
    const cfg = await fetchJson('/api/scriptforge/config');
    if (cfg && cfg.url) url = cfg.url.replace('localhost', location.hostname);
  } catch (e) { /* fall back to the default host:7432 */ }
  const existing = main.querySelector('iframe.scriptforge-frame');
  if (existing) {
    if (existing.getAttribute('src') !== url) existing.setAttribute('src', url);
    return;
  }
  main.innerHTML = `<iframe class="viz scriptforge-frame" src="${escapeAttr(url)}" style="width:100%;height:calc(100vh - 120px);border:2px solid var(--border);border-radius:8px"></iframe>`;
}
