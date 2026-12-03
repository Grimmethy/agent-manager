async function loadBrowsePanel() {
  const panel = document.getElementById('browser-panel');
  if (!panel) return;
  panel.innerHTML = '<div class="empty">Loading...</div>';
  try {
    const data = await fetchJson('/api/browse?path=' + encodeURIComponent(browsePath));
    let html = `<div class="browser-crumb">${data.path || 'Drives'}</div>`;
    if (data.parent) {
      html += `<div class="browser-entry" data-nav="${escapeAttr(data.parent)}"><span>.. (up)</span></div>`;
    }
    if (data.path) {
      html += `<div class="browser-entry" data-select="${escapeAttr(data.path)}" style="border-top:2px solid var(--border);margin-top:4px;padding-top:8px">
        <span><strong>Use this folder</strong></span><span>&rarr;</span></div>`;
    }
    for (const entry of data.entries) {
      html += `<div class="browser-entry" data-nav="${escapeAttr(entry.path)}">
        <span>${escapeHtml(entry.name)}</span>
        ${entry.isGitRepo ? '<span class="git-badge">git</span>' : ''}
      </div>`;
    }
    panel.innerHTML = html;
    panel.querySelectorAll('[data-nav]').forEach(el => {
      el.onclick = () => { browsePath = el.dataset.nav; loadBrowsePanel(); };
    });
    panel.querySelectorAll('[data-select]').forEach(el => {
      el.onclick = () => {
        setProjectPath(el.dataset.select);
        document.getElementById('project-path-input').value = projectPath;
        lastRenderedStatusKey = null;  // switched projects -- old key would wrongly suppress the new render
        browserOpen = false;
        panel.style.display = 'none';
        document.getElementById('project-select').style.display = '';
        document.getElementById('project-path-input').style.display = 'none';
        renderProjectOptions(document.getElementById('project-select'));  // reflects the freshly-browsed path, even if it's not a known Second Brain project
        refreshProjectStatus();
      };
    });
  } catch (e) {
    panel.innerHTML = `<div class="empty">Could not browse this path: ${e.message}</div>`;
  }
}

async function refreshProjectStatus() {
  const area = document.getElementById('project-status-area');
  const buildBtn = document.getElementById('build-btn');
  if (!area) return;
  if (!projectPath) {
    if (lastRenderedStatusKey !== 'no-path') {
      area.innerHTML = '<div class="empty">Enter or browse to a project path above to get started.</div>';
      lastRenderedStatusKey = 'no-path';
    }
    if (buildBtn) buildBtn.disabled = true;
    return;
  }

  let status;
  try {
    status = await fetchJson('/api/project/status?path=' + encodeURIComponent(projectPath) + '&grepDirs=' + encodeURIComponent(grepDirs));
  } catch (e) {
    if (lastRenderedStatusKey !== 'fetch-error') {
      area.innerHTML = `<div class="empty">${e.message}</div>`;
      lastRenderedStatusKey = 'fetch-error';
    }
    return;
  }

  if (buildBtn) buildBtn.disabled = status.build.running;

  // Building: the log genuinely needs to update every poll, but this branch never
  // contains an iframe, so unconditional re-render here is harmless.
  if (status.build.running) {
    area.innerHTML = '<div class="stat-row"><div class="stat"><strong>Building...</strong></div></div>'
      + '<div class="build-log">' + status.build.log.map(l => `<div>${escapeHtml(l)}</div>`).join('') + '</div>';
    lastRenderedStatusKey = 'building';
    return;
  }

  const key = status.build.error ? ('error:' + status.build.error)
    : status.graphExists ? ('graph:' + status.builtAt)
    : 'no-graph';
  if (key === lastRenderedStatusKey) return;  // nothing actually changed -- leave the iframe alone
  lastRenderedStatusKey = key;

  let html = '';
  if (status.build.error) {
    html = `<div class="stat-row"><div class="stat" style="color:var(--bad)"><strong>Build failed</strong>${escapeHtml(status.build.error)}</div></div>`;
  } else if (status.graphExists) {
    html = `
      <div class="stat-row">
        <div class="stat"><strong>${status.fileCount}</strong>files</div>
        <div class="stat"><strong>${status.communityCount}</strong>communities</div>
        <div class="stat"><strong>${status.builtAt ? new Date(status.builtAt).toLocaleString() : '?'}</strong>last built</div>
      </div>
      <iframe class="viz" src="/project/visualization?path=${encodeURIComponent(projectPath)}&grepDirs=${encodeURIComponent(grepDirs)}"></iframe>
    `;
  } else {
    html = '<div class="empty">No graph built yet for this project -- click Build Graph above.</div>';
  }
  area.innerHTML = html;
}
