'use strict';
// Checks a local Ollama model's files before anything calls it (GGUF malware, late November 2026: a program appended after the last tensor, or a chat template that tells an agent to download and run a script).
//   suspect   -> ollama-http.js refuses the call, and one security concern is filed per file
//   unchecked -> the call goes ahead; a warning is logged and one concern is filed per file
//   unknown   -> no manifest for that name (Ollama will answer for itself), or no models directory configured
// Where the models are: AGENT_MANAGER_OLLAMA_MODELS, OLLAMA_MODELS, else the one line in ~/.config/agent-manager/ollama-models-dir.
const fs = require('fs');
const os = require('os');
const path = require('path');

const COMMANDS = /powershell|invoke-webrequest|invoke-expression|\biex\b|\bcurl\s|\bwget\s|\.ps1\b|https?:\/\//i;
const WEIGHT_LAYERS = new Set(['model', 'projector', 'adapter']);
const TEXT_LAYERS = new Set(['template', 'system', 'messages']);
// ggml tensor types: [elements per block, bytes per block]. A type not listed means the end of the data cannot be computed.
const TENSOR_TYPES = { 0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 9: [32, 36], 10: [256, 84], 11: [256, 110], 12: [256, 144],
  13: [256, 176], 14: [256, 210], 15: [256, 292], 24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8], 30: [1, 2] };
const SCALAR_BYTES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

// True inside a `node --test` child (node sets NODE_TEST_CONTEXT there): such a run must not touch the machine's real model config or state.
const underTest = (env) => !!env.NODE_TEST_CONTEXT;

function modelsDir(env = process.env) {
  const set = env.AGENT_MANAGER_OLLAMA_MODELS || env.OLLAMA_MODELS;
  if (set) return set;
  if (underTest(env)) return null; // a test run does not read this machine's model config unless the test names a models folder
  try { return fs.readFileSync(path.join(env.HOME || os.homedir(), '.config', 'agent-manager', 'ollama-models-dir'), 'utf8').trim() || null; } catch { return null; }
}

// "name", "name:tag", "user/name:tag" or "host.tld/user/name:tag" -> the manifest file, or null for a name that is not one.
function manifestPath(dir, name) {
  const match = /^([A-Za-z0-9._\-/]+?)(?::([A-Za-z0-9._\-]+))?$/.exec(String(name || ''));
  if (!match) return null;
  const parts = match[1].split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..') || match[2] === '..') return null;
  const full = parts.length === 1 ? ['registry.ollama.ai', 'library', ...parts] : (parts[0].includes('.') && parts.length > 2 ? parts : ['registry.ollama.ai', ...parts]);
  return path.join(dir, 'manifests', ...full, match[2] || 'latest');
}

// Sequential reader with a window, so a header with 150,000 vocabulary strings does not cost one read each.
function reader(fd, size) {
  let buf = Buffer.alloc(0);
  let start = 0;
  let pos = 0;
  const take = (n) => {
    if (n < 0 || pos + n > size) throw new Error('header runs past the end of the file');
    if (pos < start || pos + n > start + buf.length) {
      buf = Buffer.alloc(Math.min(Math.max(n, 1 << 20), size - pos));
      fs.readSync(fd, buf, 0, buf.length, pos);
      start = pos;
    }
    const out = buf.subarray(pos - start, pos - start + n);
    pos += n;
    return out;
  };
  const u32 = () => take(4).readUInt32LE(0);
  const u64 = () => Number(take(8).readBigUInt64LE(0));
  return { take, u32, u64, str: () => take(u64()).toString('utf8'), skip: (n) => { if (n < 0 || pos + n > size) throw new Error('header runs past the end of the file'); pos += n; }, at: () => pos };
}

// -> { reasons: [why it is suspect], unchecked: null | why part of it could not be checked }
function checkGguf(file) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const reasons = [];
  try {
    const r = reader(fd, size);
    if (r.take(4).toString('latin1') !== 'GGUF') return { reasons, unchecked: 'not a GGUF file' };
    const version = r.u32();
    if (version < 2) return { reasons, unchecked: `GGUF version ${version}` };
    const tensors = r.u64();
    const keys = r.u64();
    let alignment = 32;
    const value = (type) => {
      if (type === 8) return r.str();
      if (type === 9) {
        const item = r.u32();
        const count = r.u64();
        if (item === 8) for (let i = 0; i < count; i++) r.skip(r.u64());
        else if (item === 9) for (let i = 0; i < count; i++) value(9);
        else if (SCALAR_BYTES[item]) r.skip(SCALAR_BYTES[item] * count);
        else throw new Error(`unknown value type ${item}`);
        return null;
      }
      if (!SCALAR_BYTES[type]) throw new Error(`unknown value type ${type}`);
      const raw = r.take(SCALAR_BYTES[type]);
      return type === 4 ? raw.readUInt32LE(0) : null;
    };
    for (let i = 0; i < keys; i++) {
      const key = r.str();
      const v = value(r.u32());
      if (key === 'general.alignment' && v) alignment = v;
      if (key.includes('chat_template') && typeof v === 'string') {
        const hit = COMMANDS.exec(v);
        if (hit) reasons.push(`${key} contains "${hit[0].trim()}"`);
      }
    }
    let end = 0;
    let unknownType = null;
    for (let i = 0; i < tensors; i++) {
      r.str();
      const dims = r.u32();
      let elements = 1;
      for (let d = 0; d < dims; d++) elements *= r.u64();
      const type = r.u32();
      const offset = r.u64();
      const shape = TENSOR_TYPES[type];
      if (!shape) { unknownType = type; continue; }
      end = Math.max(end, offset + Math.floor(elements / shape[0]) * shape[1]);
    }
    if (unknownType !== null) return { reasons, unchecked: `unknown tensor type ${unknownType}, so the end of the data is not known` };
    const dataEnd = Math.ceil(r.at() / alignment) * alignment + end;
    const extra = size - dataEnd;
    if (extra < 0) return { reasons, unchecked: 'shorter than its tensor table (truncated or split)' };
    if (extra >= alignment) reasons.push(`${extra} bytes after the last tensor`);
    else if (extra > 0) {
      const tail = Buffer.alloc(extra);
      fs.readSync(fd, tail, 0, extra, dataEnd);
      if (tail.some((b) => b !== 0)) reasons.push(`${extra} non-zero bytes after the last tensor`);
    }
    return { reasons, unchecked: null };
  } catch (e) {
    return { reasons, unchecked: `header could not be read (${e.message})` };
  } finally {
    fs.closeSync(fd);
  }
}

function checkLayer(dir, layer) {
  const kind = String(layer.mediaType || '').split('.').pop();
  if (!WEIGHT_LAYERS.has(kind) && !TEXT_LAYERS.has(kind)) return null;
  const file = path.join(dir, 'blobs', String(layer.digest || '').replace(':', '-'));
  if (!fs.existsSync(file)) return { reasons: [], unchecked: `${kind} file is missing` };
  if (WEIGHT_LAYERS.has(kind)) return checkGguf(file);
  const hit = COMMANDS.exec(fs.readFileSync(file, 'utf8'));
  return { reasons: hit ? [`${kind} contains "${hit[0].trim()}"`] : [], unchecked: null };
}

const statePath = (env) => env.AGENT_MANAGER_MODEL_CHECK_STATE || (underTest(env) ? path.join(os.tmpdir(), `model-check-test-${process.pid}.json`) : null) || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'model-check.json');
const readState = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } };
function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(state, null, 1));
    fs.renameSync(`${file}.${process.pid}.tmp`, file);
  } catch (e) { console.warn(`[model-check] could not save results: ${e.message}`); }
}

function fileConcern({ title, body, premium }) {
  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || path.resolve(__dirname, '..');
  require('./concern.js').file(pipelineDir, { title, body, premium, by: 'model-check' });
}

const RULES = 1; // raise when a check changes: every stored result is made again

// -> { verdict: 'clean' | 'suspect' | 'unchecked' | 'unknown', reasons: [string] }. Results are stored per file digest.
function checkModel(name, { env = process.env, raise = fileConcern } = {}) {
  const dir = modelsDir(env);
  const manifest = dir && manifestPath(dir, name);
  let layers = null;
  try { layers = JSON.parse(fs.readFileSync(manifest, 'utf8')).layers; } catch { /* no manifest for this name */ }
  if (!Array.isArray(layers)) return { verdict: 'unknown', reasons: [] };
  const file = statePath(env);
  const state = readState(file);
  const suspect = [];
  const unchecked = [];
  let changed = false;
  for (const layer of layers) {
    let result = state[layer.digest];
    if (!result || result.rules !== RULES) {
      const checked = checkLayer(dir, layer);
      if (!checked) continue;
      result = { rules: RULES, model: name, at: new Date().toISOString(), ...checked };
      const bad = result.reasons.length > 0;
      if (bad || result.unchecked) {
        const why = bad ? result.reasons.join('; ') : result.unchecked;
        console.warn(`[model-check] ${name}: ${bad ? 'SUSPECT' : 'unchecked'}: ${why}`);
        try {
          raise({ title: `${bad ? 'Suspect' : 'Unchecked'} local model: ${name}`, premium: bad,
            body: `${bad ? 'Calls to this model are refused.' : 'The model is still in use, but part of it could not be checked.'} Model ${name}, file ${layer.digest}: ${why}.` });
        } catch (e) {
          // The concern did not reach the pipeline: do not store the result, so the next call checks and raises again instead of refusing with no concern shown.
          console.warn(`[model-check] could not file the concern: ${e.message}`);
          suspect.push(...result.reasons);
          if (result.unchecked) unchecked.push(result.unchecked);
          continue;
        }
      }
      state[layer.digest] = result;
      changed = true;
    }
    suspect.push(...result.reasons);
    if (result.unchecked) unchecked.push(result.unchecked);
  }
  if (changed) writeState(file, state);
  if (suspect.length) return { verdict: 'suspect', reasons: suspect };
  return unchecked.length ? { verdict: 'unchecked', reasons: unchecked } : { verdict: 'clean', reasons: [] };
}

// For ollama-http.js: an Error when this call must not be made, else null. Only a model served by this machine can be checked.
function refusal(urlString, bodyObj, opts = {}) {
  let url;
  try { url = new URL(urlString); } catch { return null; }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !/^\/api\/(generate|chat)$/.test(url.pathname)) return null;
  const name = bodyObj && bodyObj.model;
  if (!name) return null;
  let result;
  try { result = checkModel(name, opts); } catch (e) { console.warn(`[model-check] ${name}: check failed: ${e.message}`); return null; }
  if (result.verdict !== 'suspect') return null;
  return Object.assign(new Error(`model ${name} is refused: ${result.reasons.join('; ')} (see Profession Concerns)`), { code: 'MODEL_SUSPECT' });
}

module.exports = { checkModel, checkGguf, manifestPath, modelsDir, refusal };
