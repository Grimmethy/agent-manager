'use strict';

// Read-only web fetch tool (FF-3). Fetches a URL and returns the content as text.
// Strips HTML tags if the response is text/html to provide cleaner output.
// Handles network errors, timeouts, and non-2xx responses gracefully.

const DEFAULT_TIMEOUT_MS = 30_000;

async function fetchWeb(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof url !== 'string' || !url) {
    return { url: '', content: '', status: 0, error: 'URL must be a non-empty string' };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'agent-manager-web-fetch/1.0',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      return { url, content: '', status: response.status, error: `HTTP ${response.status}: ${response.statusText}` };
    }

    const contentType = response.headers.get('content-type') || '';
    let content = await response.text();

    // Strip HTML tags if the response is text/html
    if (contentType.includes('text/html')) {
      content = stripHtml(content);
    }

    return { url, content, status: response.status };
  } catch (error) {
    if (error.name === 'AbortError') {
      return { url, content: '', status: 0, error: `Request timed out after ${timeoutMs}ms` };
    }
    return { url, content: '', status: 0, error: `Network error: ${error.message}` };
  }
}

function stripHtml(html) {
  // Remove HTML tags
  let text = html.replace(/<[^>]*>/g, ' ');
  // Decode common HTML entities
  text = text.replace(/&nbsp;/g, ' ')
             .replace(/&amp;/g, '&')
             .replace(/&lt;/g, '<')
             .replace(/&gt;/g, '>')
             .replace(/&quot;/g, '"')
             .replace(/&#39;/g, "'")
             .replace(/&apos;/g, "'");
  // Collapse whitespace
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

module.exports = { fetchWeb };
