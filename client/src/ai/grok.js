// Grok (xAI) model catalog, the same list as AIChat (aichat/server/ai/grok.js).

/**
 * xAI Grok model catalog. `efforts` lists the reasoning_effort values a model accepts;
 * an empty list means the model reasons on its own (or not at all) and the parameter is
 * left out of the request. The UI shows this list; GET /api/ai/models adds whatever the
 * provider reports live, so new models appear without a code change.
 */
const EFFORTS_4_6 = ['low', 'medium', 'high', 'xhigh'];
const EFFORTS_4_5 = ['low', 'medium', 'high'];

const GROK_MODELS = [
  { id: 'grok-4.7', label: 'Grok 4.7', group: 'Flagship', efforts: EFFORTS_4_6 },
  { id: 'grok-4.7-latest', label: 'Grok 4.7 (latest alias)', group: 'Flagship', efforts: EFFORTS_4_6 },
  { id: 'grok-4.6', label: 'Grok 4.6', group: 'Flagship', efforts: EFFORTS_4_6 },
  { id: 'grok-4.5', label: 'Grok 4.5', group: 'Flagship', efforts: EFFORTS_4_5 },
  { id: 'grok-4.5-latest', label: 'Grok 4.5 (latest alias)', group: 'Flagship', efforts: EFFORTS_4_5 },
  { id: 'grok-build-latest', label: 'Grok Build (alias of 4.5)', group: 'Flagship', efforts: EFFORTS_4_5 },
  { id: 'grok-4.3', label: 'Grok 4.3', group: 'Flagship', efforts: ['none', 'low', 'medium', 'high'] },
  { id: 'grok-4.20-0309-reasoning', label: 'Grok 4.20 (reasoning)', group: 'Grok 4.20', efforts: [] },
  { id: 'grok-4.20-0309-non-reasoning', label: 'Grok 4.20 (no reasoning)', group: 'Grok 4.20', efforts: [] },
  { id: 'grok-4.20-multi-agent-0309', label: 'Grok 4.20 Multi-agent', group: 'Grok 4.20', efforts: [] },
  { id: 'grok-4-1-fast-reasoning', label: 'Grok 4.1 Fast (reasoning)', group: 'Fast', efforts: [] },
  { id: 'grok-4-1-fast-non-reasoning', label: 'Grok 4.1 Fast (no reasoning)', group: 'Fast', efforts: [] },
  { id: 'grok-4-fast-reasoning', label: 'Grok 4 Fast (reasoning)', group: 'Fast', efforts: [] },
  { id: 'grok-4-fast-non-reasoning', label: 'Grok 4 Fast (no reasoning)', group: 'Fast', efforts: [] },
  { id: 'grok-code-fast-1', label: 'Grok Code Fast 1', group: 'Fast', efforts: [] },
  { id: 'grok-4', label: 'Grok 4', group: 'Older', efforts: [] },
  { id: 'grok-4-0709', label: 'Grok 4 (0709)', group: 'Older', efforts: [] },
  { id: 'grok-3', label: 'Grok 3', group: 'Older', efforts: [] },
  { id: 'grok-3-mini', label: 'Grok 3 Mini', group: 'Older', efforts: ['low', 'high'] },
];

const REASONING_EFFORTS = [
  { id: 'none', label: 'None' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
];

const EFFORT_IDS = new Set(REASONING_EFFORTS.map((e) => e.id));

function normalizeEffort(value) {
  const id = String(value || '').trim().toLowerCase();
  return EFFORT_IDS.has(id) ? id : '';
}

/** Effort rules for Grok 4.x ids missing from the catalog: 4.3–4.5 low–high, 4.6+ adds xhigh. */
function grokFallbackEfforts(id) {
  const m = /^grok-4\.(\d+)(?:$|[^\d])/.exec(id);
  if (!m || m[1] === '20') return [];
  const minor = Number(m[1]);
  if (minor >= 6) return EFFORTS_4_6;
  return minor >= 3 ? EFFORTS_4_5 : [];
}

/** reasoning_effort values a model accepts, including models missing from the catalog. */
function effortsFor(model) {
  const id = String(model || '').trim().toLowerCase();
  const known = GROK_MODELS.find((m) => m.id === id);
  if (known) return known.efforts;
  if (!id.startsWith('grok') || id.includes('non-reasoning')) return [];
  if (id.includes('grok-3-mini')) return ['low', 'high'];
  return grokFallbackEfforts(id);
}

/** The effort to send for this model, or '' to leave the parameter out. */
function effortToSend(model, wanted) {
  const effort = normalizeEffort(wanted);
  return effort && effortsFor(model).includes(effort) ? effort : '';
}

export { GROK_MODELS, REASONING_EFFORTS, effortsFor, effortToSend, normalizeEffort };
