// Schema for decomposition records: defines the shape of a hub's decomposition record,
// including the parent task it came from, the sub-tasks it contains, and the files
// planned for creation by the decomposition (used by the staleness check to suppress
// missing-file findings for paths that are expected to be created).

const SCHEMA_VERSION = 1;

const DECOMPOSITION_RECORD_SCHEMA = {
  // Schema version for forward compatibility
  version: { type: 'number', default: SCHEMA_VERSION },

  // The parent task ID this decomposition came from
  decomposedFrom: { type: 'string', required: true },

  // The parent task's title at decomposition time
  parentTitle: { type: 'string', default: '' },

  // The hub label (e.g. "HUB0390") assigned to this decomposition
  hubLabel: { type: 'string', default: '' },

  // The hub serial number
  hubSerial: { type: 'number', default: 0 },

  // Sub-tasks in this decomposition, each with id, title, and status
  subTasks: { type: 'array', default: () => [] },

  // Files planned for creation by this decomposition (extracted from sub-task descriptions).
  // Used by the staleness check to suppress missing-file findings for paths that are
  // expected to be created rather than truly missing. Populated by extractFilesToCreate
  // in src/decompose/decompose.js when the decomposition is built.
  filesToCreate: { type: 'array', default: () => [] },

  // Whether the parent becomes a coordinator tracking its children
  coordinating: { type: 'boolean', default: false },

  // Reason for the decomposition (e.g. "Decomposed into 3 sub-tasks")
  reason: { type: 'string', default: '' },

  // Proposal accounting
  proposalCount: { type: 'number', default: 0 },
  pieceCount: { type: 'number', default: 0 },
  proposalMismatch: { type: 'boolean', default: false },

  // Test dependency edges
  testDependencyUnresolved: { type: 'array', default: () => [] },

  // Owner gates
  ownerGates: { type: 'array', default: () => [] },
};

function validateDecompositionRecord(record) {
  const errors = [];

  if (!record || typeof record !== 'object') {
    return [{ field: '', message: 'Record must be an object' }];
  }

  for (const [field, spec] of Object.entries(DECOMPOSITION_RECORD_SCHEMA)) {
    const value = record[field];

    if (spec.required && (value === undefined || value === null || value === '')) {
      errors.push({ field, message: `Missing required field: ${field}` });
      continue;
    }

    if (value === undefined || value === null) {
      // Optional field with no value is fine
      continue;
    }

    if (spec.type === 'array' && !Array.isArray(value)) {
      errors.push({ field, message: `Field ${field} must be an array` });
    } else if (spec.type === 'string' && typeof value !== 'string') {
      errors.push({ field, message: `Field ${field} must be a string` });
    } else if (spec.type === 'number' && typeof value !== 'number') {
      errors.push({ field, message: `Field ${field} must be a number` });
    } else if (spec.type === 'boolean' && typeof value !== 'boolean') {
      errors.push({ field, message: `Field ${field} must be a boolean` });
    }
  }

  return errors;
}

function createDefaultDecompositionRecord(overrides = {}) {
  const record = {};

  for (const [field, spec] of Object.entries(DECOMPOSITION_RECORD_SCHEMA)) {
    if (spec.default !== undefined) {
      record[field] = typeof spec.default === 'function' ? spec.default() : spec.default;
    }
  }

  return { ...record, ...overrides };
}

module.exports = {
  DECOMPOSITION_RECORD_SCHEMA,
  validateDecompositionRecord,
  createDefaultDecompositionRecord,
  SCHEMA_VERSION,
};
