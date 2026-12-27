// Wiki links tab (Feature Forge 'WikiLinks callers in agent-manager' FF-4): the card is served by routes/wikilink_card.py at
// /wikilink-card, loads itself and is never redrawn by a refresh (a half-typed note stays).
function renderWikilinksTab() {
  if (document.querySelector('#main .wikilinks-frame')) return;
  document.getElementById('main').innerHTML = '<iframe class="wikilinks-frame" src="/wikilink-card" title="Wiki links" style="width:100%;height:calc(100vh - 90px);border:0"></iframe>';
}
