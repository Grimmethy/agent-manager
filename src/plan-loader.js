// Plan loader - parses and validates plan content
// Loads plan targets and ensures they conform to the plan schema

const { validateTargets } = require('./plan-schema');

function loadPlan(planContent) {
  if (!planContent) {
    return { valid: false, error: 'Plan content is required' };
  }

  let parsed;
  try {
    parsed = typeof planContent === 'string' ? JSON.parse(planContent) : planContent;
  } catch (err) {
    return { valid: false, error: `Invalid JSON: ${err.message}` };
  }

  if (!parsed.targets || !Array.isArray(parsed.targets)) {
    return { valid: false, error: 'Plan must have a targets array' };
  }

  const validation = validateTargets(parsed.targets);
  if (!validation.valid) {
    return { valid: false, error: validation.error };
  }

  return {
    valid: true,
    plan: {
      targets: validation.targets,
      metadata: parsed.metadata || null
    }
  };
}

function loadPlanFromFile(filePath, fs) {
  const content = fs.readFileSync(filePath, 'utf8');
  return loadPlan(content);
}

module.exports = {
  loadPlan,
  loadPlanFromFile
};
