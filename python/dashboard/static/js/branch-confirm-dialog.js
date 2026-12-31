// In-page confirm dialog to replace window.confirm() and window.alert() in the
// branches tab. Native dialogs freeze browser automation and can't be styled,
// copied from, or kept open while the user checks the branch.
//
// Usage:
//   const ok = await confirmDialog({
//     title: 'Merge branch?',
//     bodyLines: ['This is the confirmation text.', 'Second line.'],
//     confirmLabel: 'Merge',
//     danger: false,
//   });
//   if (ok) { /* user confirmed */ }
//
//   notify('Merged successfully', 'ok');
//   notify('Merge failed: conflict', 'error');

// Build the confirmation message text as a pure function (no DOM). Exported for tests.
function buildMergeConfirmMessage(branch, target, willConflict, conflictFiles, midFlight, hubStatus) {
  if (willConflict) {
    return `"${branch}" is flagged as WILL CONFLICT with ${target} on: ${conflictFiles || 'unknown files'}.\n\nThe merge will very likely fail and need manual resolution. Attempt it anyway?`;
  }
  if (midFlight) {
    return `"${branch}" belongs to a coordinator hub that is NOT finished (${hubStatus}).\n\nMerging now ships an incomplete decomposition -- the moved routes will 404 until the wiring task lands. Force the merge anyway?`;
  }
  return `Merge "${branch}" into ${target} and sync the live dashboard?`;
}

// Put above the merge question when the branch is held, or nothing is recorded for its current commit (verdict ''): what stands against it and why.
// '<' is replaced because the dialog renders a line holding it as HTML, and reasons are model-written text.
function buildHeldWarning(verdict, why) {
  const head = { hold: 'THIS BRANCH IS ON HOLD.', 'needs-work': 'THIS BRANCH IS MARKED NEEDS WORK.', discard: 'THIS BRANCH IS MARKED DISCARD.', '': 'THIS BRANCH HAS NO VERDICT ON ITS CURRENT COMMIT.' }[verdict];
  if (!head) return '';
  const lines = String(why || '').split('\n').filter((l) => l.trim()).slice(0, 3)
    .map((l) => (l.length > 300 ? `${l.slice(0, 300)}... (full text on the card)` : l));
  const none = verdict ? 'no reason was recorded' : 'nobody has recorded a check of it';
  return [head, `Why: ${lines.join('\n') || none}`, verdict ? 'Merging anyway overrides this as your decision.' : 'Merging anyway records it as your decision to merge.']
    .join('\n').replace(/</g, '\u2039');
}

function buildDiscardConfirmMessage(branch) {
  return `Discard "${branch}"?\n\nThis PERMANENTLY DELETES the remote branch (not just merging it later) and archives its task as dismissed. This cannot be undone from here.`;
}

// Prepend project info to a message (pure function, no DOM).
function addProjectPrefix(message, btn) {
  const root = btn && btn.dataset && btn.dataset.project;
  if (!root) return message;
  const row = btn.closest && btn.closest('[data-branch-row]');
  const chip = row && row.querySelector && row.querySelector('[data-project-chip]');
  const label = (chip && chip.dataset && chip.dataset.projectChip) || root;
  return `PROJECT: ${label}\n(not the active project -- this runs in ${root})\n\n${message}`;
}

// Create the dialog DOM. Returns the dialog element.
function createDialog({title, bodyLines, confirmLabel, confirmClass, danger}) {
  const dialog = document.createElement('div');
  dialog.className = 'branch-confirm-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'branch-confirm-title');

  const overlay = document.createElement('div');
  overlay.className = 'branch-confirm-overlay';
  overlay.appendChild(dialog);

  dialog.innerHTML = `
    <div class="branch-confirm-header">
      <h2 id="branch-confirm-title">${escapeHtml(title)}</h2>
    </div>
    <div class="branch-confirm-body"></div>
    <div class="branch-confirm-footer">
      <button id="branch-confirm-cancel" class="secondary">${danger ? 'Cancel' : 'Cancel'}</button>
      <button id="branch-confirm-ok" class="${confirmClass || (danger ? 'danger' : 'action')}">${confirmLabel || 'OK'}</button>
    </div>
  `;

  const body = dialog.querySelector('.branch-confirm-body');
  if (Array.isArray(bodyLines)) {
    bodyLines.forEach(line => {
      const p = document.createElement('p');
      if (p.style) p.style.overflowWrap = 'anywhere'; // branch names and reasons must wrap at phone width
      if (typeof line === 'string' && line.includes('<')) {
        p.innerHTML = line;
      } else {
        p.textContent = line;
      }
      body.appendChild(p);
    });
  } else if (typeof bodyLines === 'string') {
    if (bodyLines.includes('<')) {
      body.innerHTML = bodyLines;
    } else {
      const p = document.createElement('p');
      p.textContent = bodyLines;
      body.appendChild(p);
    }
  }

  return { dialog, overlay, cancelBtn: dialog.querySelector('#branch-confirm-cancel'), okBtn: dialog.querySelector('#branch-confirm-ok') };
}

// Show the dialog and return a promise that resolves to true (confirm) or false (cancel).
function confirmDialog({title, bodyLines, confirmLabel, danger = false, focusCancel = false} = {}) {
  return new Promise((resolve) => {
    const { dialog, overlay, cancelBtn, okBtn } = createDialog({
      title,
      bodyLines,
      confirmLabel: confirmLabel || (danger ? 'Delete' : 'Confirm'),
      confirmClass: danger ? 'danger' : 'action',
      danger,
    });

    // Ensure modal-backdrop and modal-content exist (injected by core-ui.js normally)
    let backdrop = document.getElementById('modal-backdrop');
    let content = document.getElementById('modal-content');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'modal-backdrop';
      backdrop.className = 'open';
      document.body.appendChild(backdrop);
    }
    if (!content) {
      content = document.createElement('div');
      content.id = 'modal-content';
      backdrop.appendChild(content);
    }

    // Clear previous content and add dialog
    content.innerHTML = '';
    content.appendChild(dialog);
    backdrop.classList.add('open');

    // Focus management
    if (danger && !focusCancel) {
      okBtn.focus();
    } else {
      cancelBtn.focus();
    }

    // Keyboard handler
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup();
        resolve(false);
      } else if (e.key === 'Enter' && !danger) {
        e.preventDefault();
        cleanup();
        resolve(true);
      }
    };

    // Button handlers
    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    const onConfirm = () => {
      cleanup();
      resolve(true);
    };

    const cleanup = () => {
      document.removeEventListener('keydown', onKeyDown);
      cancelBtn.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onConfirm);
      backdrop.classList.remove('open');
      // Remove dialog from DOM
      if (dialog.parentNode) {
        dialog.parentNode.removeChild(dialog);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onConfirm);
  });
}

// Notify the user of success or failure. Replaces alert().
function notify(message, kind = 'info') {
  // Create a temporary notification
  const notif = document.createElement('div');
  notif.className = `branch-notify branch-notify-${kind}`;
  notif.textContent = message;
  notif.setAttribute('role', 'status');
  notif.setAttribute('aria-live', 'polite');

  // Append to body
  document.body.appendChild(notif);

  // Auto-remove after 5 seconds
  setTimeout(() => {
    if (notif.parentNode) {
      notif.parentNode.removeChild(notif);
    }
  }, 5000);

  // Focus the notification for accessibility
  notif.focus();
}

// Export for tests
if (typeof module !== 'undefined') module.exports = { buildHeldWarning, buildMergeConfirmMessage, buildDiscardConfirmMessage, addProjectPrefix, confirmDialog, notify };
