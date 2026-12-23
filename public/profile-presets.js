// profile-presets.js — built-in profile templates for common Claude Code
// backends. Selecting a preset opens the profile editor pre-filled with the
// template's name + env vars; the user fills the system env-var that holds
// their auth token (e.g. DEEPSEEK_API_KEY) and saves.
//
// Auth tokens are intentionally referenced as "$XXX_API_KEY" rather than
// hard-coded — that way these presets can be checked into a repo without
// leaking secrets, and each user just sets the corresponding env var on
// their host (setx on Windows, ~/.zshrc on mac/linux, etc.).
//
// Sources (verified against official provider docs, 2026):
//   - DeepSeek: https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code
//   - Z.ai (GLM): https://docs.z.ai/scenario-example/develop-tools/claude
//   - OpenRouter: https://openrouter.ai/docs/guides/coding-agents/claude-code-integration

(function () {
  const PROFILE_PRESETS = [
    {
      key: 'fable', name: 'Claude Fable', harness: 'claude', model: 'fable', icon: 'anthropic', env: {},
      summary: 'Claude Code on Fable with your Claude login. A strong planner or orchestrator.',
    },
    {
      key: 'opus', name: 'Claude Opus', harness: 'claude', model: 'opus', icon: 'anthropic', env: {},
      summary: 'Claude Code on Opus with your Claude login. A strong orchestrator or reviewer.',
    },
    {
      key: 'deepseek-pi', name: 'DeepSeek Flash (Pi)', harness: 'pi', model: 'deepseek/deepseek-flash', thinking: 'high', icon: 'deepseek', env: {},
      summary: 'Pi on DeepSeek Flash. A cheap, fast thinker.', tokenEnvHint: 'DEEPSEEK_API_KEY',
    },
    {
      key: 'anthropic',
      name: 'Anthropic (Claude Code default)',
      summary: 'Pass-through profile — uses Anthropic with $ANTHROPIC_API_KEY from your host env.',
      env: {
        // Empty values are explicitly cleared at spawn — we don't want a
        // stale BASE_URL from a previous profile leaking through. The auth
        // token is read from the user's standard env var name.
        ANTHROPIC_BASE_URL: '',
        ANTHROPIC_AUTH_TOKEN: '$ANTHROPIC_API_KEY',
        // Stability flags — see comment block on the deepseek preset.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      },
      tokenEnvHint: 'ANTHROPIC_API_KEY',
      icon: 'anthropic',
    },
    {
      key: 'deepseek',
      name: 'DeepSeek Flash (Claude Code)',
      summary: 'Claude Code on DeepSeek V4.1 Flash. Set DEEPSEEK_API_KEY on your host.',
      icon: 'deepseek',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: '$DEEPSEEK_API_KEY',
        ANTHROPIC_MODEL: 'deepseek-flash[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
        CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash',
        CLAUDE_CODE_EFFORT_LEVEL: 'max',
        // Override metadata.user_id with a clean static value. DeepSeek's
        // Anthropic-compat endpoint validates user_id against the regex
        // ^[a-zA-Z0-9_-]+$. Claude Code's default user_id (a hash + suffix
        // for sub-agent calls) contains characters that fail the regex,
        // producing "400 Invalid 'user_id'" errors mid-session, especially
        // once subagents are spawned. CLAUDE_CODE_EXTRA_BODY is shallow-
        // merged into every API request body, so this metadata block
        // replaces whatever Claude Code constructed.
        CLAUDE_CODE_EXTRA_BODY: '{"metadata":{"user_id":"switchboard-deepseek"}}',
        // Stability flags for third-party Anthropic-compatible endpoints:
        //   NONESSENTIAL_TRAFFIC=1 — bundles DISABLE_AUTOUPDATER /
        //     DISABLE_BUG_COMMAND / DISABLE_ERROR_REPORTING / DISABLE_TELEMETRY
        //     so Claude Code doesn't try to phone home to anthropic.com while
        //     pointed at a different host.
        //   EXPERIMENTAL_BETAS=1 — suppresses Anthropic-specific beta
        //     headers (structured-outputs, etc.) that proxies don't
        //     understand and that have caused 4xx errors in the wild.
        // Both are safe-but-conservative on first-party Anthropic too.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      },
      tokenEnvHint: 'DEEPSEEK_API_KEY',
    },
    {
      key: 'glm',
      name: 'GLM (Z.ai)',
      summary: 'Z.ai GLM-5.x via Anthropic-compatible endpoint. Set ZAI_API_KEY on your host.',
      icon: 'glm',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        ANTHROPIC_AUTH_TOKEN: '$ZAI_API_KEY',
        // Long timeout — GLM's reasoning mode can take a while.
        API_TIMEOUT_MS: '3000000',
        // Z.ai docs recommend leaving model mapping to the server, but we
        // include the defaults explicitly so behaviour is reproducible.
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-4.7',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.5-air',
        // Stability flags — see comment block on the deepseek preset.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      },
      tokenEnvHint: 'ZAI_API_KEY',
    },
    {
      key: 'openrouter',
      name: 'OpenRouter',
      summary: 'OpenRouter\'s Anthropic skin — failover across providers. Set OPENROUTER_API_KEY on your host.',
      icon: 'openrouter',
      env: {
        ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
        ANTHROPIC_AUTH_TOKEN: '$OPENROUTER_API_KEY',
        // OpenRouter docs explicitly require ANTHROPIC_API_KEY to be empty
        // (not unset) to prevent the SDK preferring it over AUTH_TOKEN.
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'anthropic/claude-opus-4.7',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'anthropic/claude-sonnet-4.6',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic/claude-haiku-4.5',
        CLAUDE_CODE_SUBAGENT_MODEL: 'anthropic/claude-opus-4.7',
        // Stability flags — see comment block on the deepseek preset.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      },
      tokenEnvHint: 'OPENROUTER_API_KEY',
    },
  ];

  /** Templates for the models in Pi's models.json. A local one is offered under Claude Code too. */
  function piTargetPresets(models) {
    return models.flatMap(m => {
      const where = m.local ? 'local' : 'remote';
      const out = [{ key: `pi-${m.model}`, name: `${m.id} (Pi)`, harness: 'pi', model: m.model, env: {}, summary: `Pi on ${m.model}, ${where}.` }];
      if (m.local) out.push({
        key: `claude-${m.model}`, name: `${m.id} (Claude Code)`, harness: 'claude', model: m.id,
        summary: 'Claude Code on the same local server. It must offer the Anthropic /v1/messages API.',
        env: {
          ANTHROPIC_BASE_URL: m.baseUrl.replace(/\/v1\/?$/, ''), ANTHROPIC_AUTH_TOKEN: 'local', ANTHROPIC_API_KEY: '',
          ANTHROPIC_DEFAULT_OPUS_MODEL: m.id, ANTHROPIC_DEFAULT_SONNET_MODEL: m.id, ANTHROPIC_DEFAULT_HAIKU_MODEL: m.id,
          CLAUDE_CODE_SUBAGENT_MODEL: m.id, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        },
      });
      return out;
    });
  }

  window.piTargetPresets = piTargetPresets;
  window.PROFILE_PRESETS = PROFILE_PRESETS;
})();
