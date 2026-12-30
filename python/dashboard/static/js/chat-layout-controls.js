// Show/hide controls for the chat sidebar on the dashboard host page (feature dashboard-sidebar FF-1, host half; the chat screen reads the
// state in the chat plugin's static/sidebar-flags.js). Two buttons above the chat iframe: Hide chats / Show chats and Hide minis / Show minis,
// and one note line. State lives in the chat plugin: GET and POST <proxyBase>/api/chat/sidebar-state ({showAllChats, showMinis}); after a change the
// page tells the iframe with postMessage {type: 'agent-manager-chat-layout'} (an event, never a timer). Plain <script>: the names below are globals.
// Stop all (dashboard-sidebar FF-1, Stop all half): lists the running chats from the same state answer (toStop), shows them with a confirm line on the
// page (no native dialog), and on Confirm calls the chat plugin's EXISTING per-chat route POST <proxyBase>/api/chat/<id>/stop once per listed chat. No second stop path.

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

// Stop all, the list: only a 200 with a toStop array of ids is trusted; anything else says why and stops nothing.
function chatStopAllIds(status, body) {
  const list = body && typeof body === 'object' ? body.toStop : null;
  if (status === 200 && Array.isArray(list)) return { ids: list.filter((x) => typeof x === 'string' && x), note: null };
  return { ids: null, note: 'Could not list the running chats (' + chatLayoutWhy(status, body) + ').' };
}

function chatStopAllText(ids) {
  if (!ids.length) return 'No chat is running.';
  return 'Stop ' + ids.length + (ids.length === 1 ? ' running chat' : ' running chats') + '? ' + ids.join(', ') + '.';
}

// results: [{id, status}] one per chat asked to stop. 200 = stopping; 404 = no longer running (it finished first); anything else is named.
function chatStopAllSummary(results) {
  const stopping = results.filter((r) => r.status === 200).length;
  const gone = results.filter((r) => r.status === 404).length;
  const failed = results.filter((r) => r.status !== 200 && r.status !== 404);
  const parts = [];
  if (stopping) parts.push('Stopping ' + stopping + (stopping === 1 ? ' chat' : ' chats'));
  if (gone) parts.push(gone + ' had already finished');
  failed.forEach((r) => parts.push('could not stop ' + r.id + ' (' + chatLayoutWhy(r.status, null) + ')'));
  return (parts.join('; ') || 'Nothing to stop') + '.';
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
  const stopBtn = mk('layout-stopall'); stopBtn.textContent = 'Stop all';
  const confirmBox = doc.createElement('div'); confirmBox.className = 'stopall-confirm'; confirmBox.hidden = true;
  const confirmText = doc.createElement('span'); confirmText.className = 'stopall-text';
  const yesBtn = mk('stopall-yes'); const noBtn = mk('stopall-no'); noBtn.textContent = 'Cancel';
  confirmBox.appendChild(confirmText); confirmBox.appendChild(yesBtn); confirmBox.appendChild(noBtn);
  bar.appendChild(stopBtn); bar.appendChild(confirmBox);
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
  const busy = (on) => { chatsBtn.disabled = on; minisBtn.disabled = on; stopBtn.disabled = on; yesBtn.disabled = on; noBtn.disabled = on; };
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
  let pending = [];
  const closeConfirm = () => { confirmBox.hidden = true; pending = []; };
  // Tap 1: list the running chats and ask on the page. Nothing is stopped here.
  const askStopAll = async () => {
    busy(true);
    try {
      closeConfirm();
      const { status, data } = await call('GET');
      const r = chatStopAllIds(status, data);
      if (!r.ids) { note.textContent = r.note; return; }
      if (!r.ids.length) { note.textContent = chatStopAllText(r.ids); return; }
      note.textContent = '';
      pending = r.ids;
      confirmText.textContent = chatStopAllText(r.ids);
      yesBtn.textContent = 'Stop ' + r.ids.length;
      confirmBox.hidden = false;
    } finally { busy(false); }
  };
  // Tap 2 (Confirm): one call to the existing per-chat stop route for each chat that was listed, one after another; every answer is reported.
  const confirmStopAll = async () => {
    const ids = pending;
    busy(true);
    try {
      closeConfirm();
      const results = [];
      for (const id of ids) {
        let status = 0;
        try { status = (await fetchFn(proxyBase + '/api/chat/' + encodeURIComponent(id) + '/stop', { method: 'POST' })).status; } catch (e) { /* no answer: named in the summary */ }
        results.push({ id, status });
      }
      note.textContent = chatStopAllSummary(results);
    } finally { busy(false); }
  };
  stopBtn.onclick = () => askStopAll();
  yesBtn.onclick = () => confirmStopAll();
  noBtn.onclick = () => { closeConfirm(); note.textContent = ''; };
  paint();
  load();
  return { bar, load, change, askStopAll, confirmStopAll };
}
