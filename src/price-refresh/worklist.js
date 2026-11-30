/**
 * Fetches the item worklist from the private trade-calculator API.
 * Returns normalized array of {itemId, productUrl} entries.
 * Rejects any URL that is not a warhammer.com product page.
 */

const API_BASE = process.env.TRADE_CALCULATOR_URL || 'http://127.0.0.1:7460';
const WARHAMMER_PRODUCT_PATTERN = /^https?:\/\/(www\.)?warhammer\.com\/products\//i;

/**
 * Fetch items from the trade-calculator API that need price work.
 * @param {string} status - Item status to fetch (default: 'listed')
 * @returns {Promise<Array>} Array of items from the API
 */
async function fetchItems(status = 'listed') {
  const url = `${API_BASE}/api/inventory/items?status=${encodeURIComponent(status)}&limit=500`;
  
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`API request failed: ${response.status} ${response.statusText}`);
    }
    const data = await response.json();
    return data.items || [];
  } catch (error) {
    throw new Error(`Failed to fetch worklist from trade-calculator: ${error.message}`);
  }
}

/**
 * Construct a warhammer.com product URL from an item.
 * @param {Object} item - Item from the API
 * @returns {string|null} Constructed product URL or null if cannot construct
 */
function constructProductUrl(item) {
  // Try to construct URL from item code or name
  const code = item.code || '';
  const name = item.name || '';
  
  if (!code && !name) {
    return null;
  }
  
  // Use item code if available (typically format like GW40KTXSC-019)
  if (code) {
    const slug = code.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    return `https://www.warhammer.com/products/${slug}`;
  }
  
  // Fall back to name-based URL (less reliable)
  const slug = name.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80);
  
  if (!slug) return null;
  return `https://www.warhammer.com/products/${slug}`;
}

/**
 * Validate that a URL is a warhammer.com product page.
 * @param {string} url - URL to validate
 * @returns {boolean} True if URL is a valid warhammer.com product page
 */
function isWarhammerProductUrl(url) {
  if (!url || typeof url !== 'string') {
    return false;
  }
  
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'www.warhammer.com' || parsed.hostname === 'warhammer.com';
  } catch (error) {
    return false;
  }
}

/**
 * Build the worklist: fetch items and normalize to {itemId, productUrl} entries.
 * Rejects any URL that is not a warhammer.com product page.
 * @returns {Promise<Array<{itemId: string, productUrl: string}>>} Normalized worklist
 */
async function buildWorklist() {
  const items = await fetchItems();
  
  const worklist = [];
  
  for (const item of items) {
    const itemId = item.code || item.id;
    if (!itemId) continue;
    
    // Try to get product URL from item links first
    let productUrl = null;
    
    if (item.links) {
      // links is space-separated "channel|url" pairs
      const linkParts = item.links.split(' ');
      for (const part of linkParts) {
        const pipeIndex = part.indexOf('|');
        if (pipeIndex === -1) continue;
        
        const url = part.slice(pipeIndex + 1);
        if (isWarhammerProductUrl(url)) {
          productUrl = url;
          break;
        }
      }
    }
    
    // If no warhammer URL found in links, construct one
    if (!productUrl) {
      productUrl = constructProductUrl(item);
    }
    
    // Validate the URL is a warhammer.com product page
    if (!productUrl || !isWarhammerProductUrl(productUrl)) {
      continue; // Reject non-warhammer URLs
    }
    
    worklist.push({
      itemId,
      productUrl
    });
  }
  
  return worklist;
}

module.exports = {
  buildWorklist,
  fetchItems,
  constructProductUrl,
  isWarhammerProductUrl
};
