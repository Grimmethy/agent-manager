// Resize the graph viz iframe's vis-network to the iframe's box (the top-level window's resize listener calls this).
// A cross-origin viz frame cannot be read: reading contentWindow.network throws a SecurityError. That read is caught here and the
// frame is skipped (returns false) instead of leaving an uncaught exception in the page console. Plain <script>: the names below are globals.

function resizeVizFrame(iframe) {
  if (!iframe) return false;
  let net;
  try {
    net = iframe.contentWindow && iframe.contentWindow.network;
  } catch (e) {
    // Cross-origin frame: its window cannot be read. Skip it.
    return false;
  }
  if (!net) return false;
  const rect = iframe.getBoundingClientRect();
  net.setSize(rect.width + 'px', rect.height + 'px');
  net.redraw();
  return true;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { resizeVizFrame };
