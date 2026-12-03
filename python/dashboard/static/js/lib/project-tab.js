async function renderProjectOptions(select) {
  if (!select) return;
  let extras = [];
  try {
    const data = await fetchJson('/api/second-brain/projects');
    extras = (data.projects || []).map((p) => ({ label: p.name, repoRoot: p.path }));
  } catch (e) { /* Second Brain not configured -- extras stay empty */ }
  let registered = [];
  let serverRoot = '';
  try {
    const status = await fetchJson('/api/pipeline/status');
    registered = status.registeredProjects || [];
    serverRoot = status.activeRepoRoot || '';
  } catch (e) { /* status unavailable -- Second Brain entries only */ }
  // Selection follows the browser's current path. On tab entry enterProjectTab() has already synced projectPath to the server's activeRepoRoot, so the two agree there.
  const options = buildProjectOptions(registered, extras, projectPath || serverRoot);
  let html = '<option value="">Select a project...</option>';
  for (const o of options) {
    html += `<option value="${escapeAttr(o.path)}"${o.selected ? ' selected' : ''}>${escapeHtml(o.label || o.path)}</option>`;
  }
  select.innerHTML = html;
  const chosen = options.find((o) => o.selected);
  select.value = chosen ? chosen.path : '';
}

function drainsNoteHtml(status) {
  if (!Array.isArray(status.drains) || !status.drains.length) return '';
  return `<div class="meta">Drains still running: ${status.drains.map((d) => escapeHtml(d.name)).join(', ')}. A stop ends them; the watchdog stops stragglers.</div>`;
}
