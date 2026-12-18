// Show/hide controls for the chat sidebar on the dashboard host page (feature dashboard-sidebar FF-1, host half; the chat screen reads the
// state in the chat plugin's static/sidebar-flags.js). Two buttons above the chat iframe: Hide chats / Show chats and Hide minis / Show minis,
// and one note line. State lives in the chat plugin: GET and POST <proxyBase>/api/chat/sidebar-state ({showAllChats, showMinis}); after a change the
// page tells the iframe with postMessage {type: 'agent-manager-chat-layout'} (an event, never a timer). Plain <script>: the names below are globals.
// Stop all is NOT here: it needs the chat plugin's per-chat stop route (not built), and is its own piece.

function chatLayoutLabels(flags) {
  const f = flags || {};
  return { chats: f.showAllChats === false ? 'Show chats' : 'Hide chats', minis: f.showMinis === false ? 'Show minis' : 'Hide minis' };
}

// The POST body that flips one flag: kind 'chats' or 'minis'. Anything else changes nothing (null).
function chatLayoutUpdate(kind, flags) {
  const f = flags || {};
  if (kind === 'chats') return { showAllChats: f.showAllChats === false };
  if (kind === 'minis') return { showMinis: f.showMinis === false };
  return null;
}

function chatLayoutWhy(status, body) {
  if (body && typeof body.reason === 'string' && body.reason) return body.reason;
  return status ? 'HTTP ' + status : 'no answer from the chat plugin';
}

function chatLayoutGoodFlags(status, body) {
  const f = body && typeof body === 'object' ? body.flags : null;
  return status === 200 && f && typeof f.showAllChats === 'boolean' && typeof f.showMinis === 'boolean' ? { showAllChats: f.showAllChats, showMinis: f.showMinis } : null;
}

// Reading the state: an unreadable answer shows the buttons for the shown state (the chat screen shows everything then too) and says so.
function chatLayoutRead(status, body) {
  const flags = chatLayoutGoodFlags(status, body);
  if (flags) return { flags, note: typeof body.warning === 'string' && body.warning ? body.warning : null };
  return { flags: { showAllChats: true, showMinis: true }, note: 'Could not read the show/hide setting (' + chatLayoutWhy(status, body) + ').' };
}

// Changing it: only a 200 with both flags is a success; a refusal leaves the buttons as they were and names the reason.
function chatLayoutOutcome(status, body) {
  const flags = chatLayoutGoodFlags(status, body);
  if (flags) return { ok: true, flags, note: null };
  return { ok: false, note: 'Not changed: ' + chatLayoutWhy(status, body) + '.' };
}

// Builds the bar into `aside` (call it BEFORE the iframe is appended so the bar sits above it) and reads the state once.
// deps: proxyBase, doc, fetchFn, getFrame() -> the chat iframe element or null.
function mountChatLayoutControls(aside, deps) {
  const { proxyBase, doc, fetchFn, getFrame } = deps;
  const url = proxyBase + '/api/chat/sidebar-state';
  const bar = doc.createElement('div');
  bar.className = 'plugin-sidebar-controls';
  const mk = (cls) => { const b = doc.createElement('button'); b.type = 'button'; b.className = 'secondary ' + cls; return b; };
  const chatsBtn = mk('layout-chats'); const minisBtn = mk('layout-minis');
  const note = doc.createElement('span'); note.className = 'layout-note';
  bar.appendChild(chatsBtn); bar.appendChild(minisBtn); bar.appendChild(note);
  aside.appendChild(bar);
  let flags = { showAllChats: true, showMinis: true };
  const paint = () => { const l = chatLayoutLabels(flags); chatsBtn.textContent = l.chats; minisBtn.textContent = l.minis; };
  const call = async (method, body) => {
    let status = 0; let data = null;
    try {
      const r = await fetchFn(url, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body });
      status = r.status;
      data = await r.json().catch(() => null);
    } catch (e) { /* no answer: chatLayoutRead / chatLayoutOutcome name it */ }
    return { status, data };
  };
  const busy = (on) => { chatsBtn.disabled = on; minisBtn.disabled = on; };
  const load = async () => {
    const { status, data } = await call('GET');
    const r = chatLayoutRead(status, data);
    flags = r.flags; note.textContent = r.note || ''; paint();
  };
  const change = async (kind) => {
    busy(true);
    try {
      const { status, data } = await call('POST', JSON.stringify(chatLayoutUpdate(kind, flags)));
      const o = chatLayoutOutcome(status, data);
      if (o.ok) {
        flags = o.flags; note.textContent = ''; paint();
        const frame = getFrame && getFrame();
        if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'agent-manager-chat-layout' }, '*');
      } else {
        note.textContent = o.note;
      }
    } finally { busy(false); }
  };
  chatsBtn.onclick = () => change('chats');
  minisBtn.onclick = () => change('minis');
  paint();
  load();
  return { bar, load, change };
}
