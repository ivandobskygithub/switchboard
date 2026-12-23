// launch-targets.js — what "run this on Qwen under Pi" means.
//
// A launch target is a saved profile (profiles.js) that may also name the CLI,
// model and thinking level to use. A profile from before targets existed has
// only environment variables; it keeps working as a Claude target.
//
//   { id, name, icon?, env: {}, harness?: 'claude'|'codex'|'pi',
//     model?, thinking? }

const HARNESS_IDS = ['claude', 'codex', 'pi'];
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/@+~[\]-]{0,127}$/;
const THINKING_RE = /^(?:off|minimal|low|medium|high|xhigh|max|ultra)$/;

// Session option that carries each setting, per CLI.
const OPTION_KEYS = {
  claude: { model: 'model', thinking: 'effort' },
  codex: { model: 'codexModel', thinking: 'codexEffort' },
  pi: { model: 'piModel', thinking: 'piThinking' },
};

/** Why a profile's target fields are not acceptable, or null. */
function targetError(p) {
  const set = (v) => v !== undefined && v !== null && v !== '';
  if (set(p.harness) && !HARNESS_IDS.includes(p.harness)) return 'unknown CLI';
  if (set(p.model) && (typeof p.model !== 'string' || !MODEL_RE.test(p.model))) return 'invalid model name';
  if (set(p.thinking) && (typeof p.thinking !== 'string' || !THINKING_RE.test(p.thinking))) return 'invalid thinking level';
  return null;
}

function harnessOf(profile) {
  return profile?.harness || 'claude';
}

/**
 * Session options with a target's model and thinking level applied.
 *
 * A target the user picked is a decision about the model, so it wins over the
 * folder's and global defaults already merged into the options. The default
 * profile is not a pick: it only fills in what is unset.
 */
function applyTarget(options, profile, { picked = true } = {}) {
  const out = { ...(options || {}) };
  if (!profile) return out;
  const keys = OPTION_KEYS[harnessOf(profile)];
  for (const field of ['model', 'thinking']) {
    if (profile[field] && (picked || !out[keys[field]])) out[keys[field]] = profile[field];
  }
  return out;
}

/**
 * The target a launch uses and the CLI it runs on.
 *
 * `recorded` is the CLI that wrote an existing session. Its transcript can
 * only be resumed there, so a picked target for another CLI is an error (that
 * is what a handoff is for) and a default one is ignored.
 */
function resolveLaunch({ profileId, runtime, recorded, profiles, defaultProfileId, recalled = null }) {
  // A resumed session goes back to the target it last ran on, on the same
  // terms: one that was only the default still does not override the folder.
  if (!profileId && recalled) {
    const last = profiles.find(p => p.id === recalled.id && (!recorded || harnessOf(p) === recorded));
    if (last) return { ok: true, runtime: harnessOf(last), profile: last, picked: recalled.picked };
  }
  const byId = (id) => profiles.find(p => p.id === id) || null;
  const picked = profileId && profileId !== 'none' ? byId(profileId) : null;
  if (profileId && profileId !== 'none' && !picked) {
    return { ok: false, error: 'The launch target this session uses no longer exists. Pick another one.' };
  }
  if (picked) {
    const harness = harnessOf(picked);
    if (recorded && recorded !== harness) {
      return { ok: false, error: `This session was written by ${recorded}, so "${picked.name}" (${harness}) cannot resume it. Use "Continue on…" to hand it over.` };
    }
    return { ok: true, runtime: harness, profile: picked, picked: true };
  }
  const chosen = recorded || runtime || null;
  const fallback = profileId === 'none' || !defaultProfileId ? null : byId(defaultProfileId);
  if (fallback && (!chosen || harnessOf(fallback) === chosen)) {
    return { ok: true, runtime: harnessOf(fallback), profile: fallback, picked: false };
  }
  return { ok: true, runtime: chosen || 'claude', profile: null, picked: false };
}

const LOCAL_HOST_RE = /^(?:localhost|127(?:\.\d+){3}|\[?::1\]?|0\.0\.0\.0|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}|[^.]+\.local)$/i;

function isLocalUrl(url) {
  try { return LOCAL_HOST_RE.test(new URL(url).hostname); } catch { return false; }
}

/** Does the model run on this machine or network? `piModels` from the Pi harness. */
function isLocal(profile, piModels = []) {
  if (!profile) return false;
  if (harnessOf(profile) === 'pi') {
    const model = String(profile.model || '').replace(/:[a-z]+$/, '');
    const hit = piModels.find(m => m.model === model || m.id === model);
    return !!hit && isLocalUrl(hit.baseUrl);
  }
  return isLocalUrl(profile.env?.ANTHROPIC_BASE_URL);
}

/**
 * Whether the dollar figure a CLI reports can be believed. Claude Code prices
 * every token as if Anthropic had served it, so with another backend its
 * number describes a bill nobody gets.
 */
function costIsReal(profile) {
  if (harnessOf(profile) !== 'claude') return true;
  const url = profile?.env?.ANTHROPIC_BASE_URL;
  if (!url) return true;
  try { return new URL(url).hostname.endsWith('anthropic.com'); } catch { return false; }
}

/** Find a target by id or, ignoring case, by name. An unambiguous part of a name will do. */
function findTarget(profiles, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const exact = profiles.find(p => p.id.toLowerCase() === q || p.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = profiles.filter(p => p.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0] : null;
}

module.exports = { HARNESS_IDS, OPTION_KEYS, targetError, harnessOf, applyTarget, resolveLaunch, isLocal, isLocalUrl, costIsReal, findTarget };
