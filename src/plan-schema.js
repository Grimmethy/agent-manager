// Plan target schema definition
// Defines the structure for plan targets with a create field

const PLAN_TARGET_SCHEMA = {
  type: 'object',
  required: ['path'],
  properties: {
    path: {
      type: 'string',
      description: 'File path relative to repository root'
    },
    create: {
      type: 'boolean',
      description: 'Whether this target should be created if it does not exist',
      default: false
    }
  },
  additionalProperties: false
};

function validateTarget(target) {
  if (!target || typeof target !== 'object') {
    return { valid: false, error: 'Target must be an object' };
  }

  if (typeof target.path !== 'string' || target.path.length === 0) {
    return { valid: false, error: 'Target must have a non-empty string path' };
  }

  if (target.create !== undefined && typeof target.create !== 'boolean') {
    return { valid: false, error: 'Target create field must be a boolean' };
  }

  return { valid: true, target: { ...target, create: target.create || false } };
}

function validateTargets(targets) {
  if (!Array.isArray(targets)) {
    return { valid: false, error: 'Targets must be an array' };
  }

  const validated = [];
  for (let i = 0; i < targets.length; i++) {
    const result = validateTarget(targets[i]);
    if (!result.valid) {
      return { valid: false, error: `Target at index ${i}: ${result.error}` };
    }
    validated.push(result.target);
  }

  return { valid: true, targets: validated };
}

module.exports = {
  PLAN_TARGET_SCHEMA,
  validateTarget,
  validateTargets
};
