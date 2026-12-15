export const hikooEnv = {
  get home() { return process.env.HIKOO_HOME; },
  get privateHome() { return process.env.HIKOO_PRIVATE_HOME; },
  get bundledPluginsDir() { return process.env.HIKOO_BUNDLED_PLUGINS_DIR; },
  get marketDir() { return process.env.HIKOO_MARKET_DIR; },
  get releaseKeyFile() { return process.env.HIKOO_RELEASE_KEY_FILE; },
  get adapterPackages() { return process.env.HIKOO_ADAPTER_PACKAGES; },
  get daemonEndpoint() { return process.env.HIKOO_DAEMON_ENDPOINT; },
  get memberKeyFile() { return process.env.HIKOO_MEMBER_KEY_FILE; },
  get hostMcpName() { return process.env.HIKOO_HOST_MCP_NAME; },
  /** `1`, `true` or `yes` turns off the anonymous market install count. */
  get disableInstallPing() { return process.env.HIKOO_DISABLE_INSTALL_PING; },
  get debug() { return process.env.VORTEX_DEBUG; },
  get pluginId() { return process.env.VORTEX_PLUGIN_ID; },
  get pluginDataDir() { return process.env.VORTEX_PLUGIN_DATA_DIR; },
  get pluginConfigDir() { return process.env.VORTEX_PLUGIN_CONFIG_DIR; },
  get pluginCacheDir() { return process.env.VORTEX_PLUGIN_CACHE_DIR; },
};

export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  if (!text) return text;
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed && trimmed !== secret && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

const secretValue = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\[REDACTED\]|(?:(?:bearer|basic)[ \t]+)?[^\s,;&}\]]+)/.source;
const secretAssignment = new RegExp(
  /((?<![\w-])[\w-]*(?:token|api[_-]?key|member[_-]?key|secret|password|authorization|cookie)["'\x60]?\s*[:=]\s*)/.source + secretValue,
  "gi",
);
const secretEnvAssignment = new RegExp(
  /((?<![\w-])(?=[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY))[A-Z_][A-Z0-9_]*[ \t]*=[ \t]*)/.source + secretValue,
  "g",
);
const secretArgument = new RegExp(
  /((?<![\w-])--(?:token|api-key|password|secret|authorization)[ \t]+)(?!--)/.source + secretValue,
  "gi",
);

export function redactLogText(text: string): string {
  return text
    .replace(secretAssignment, "$1[REDACTED]")
    .replace(secretEnvAssignment, "$1[REDACTED]")
    .replace(secretArgument, "$1[REDACTED]")
    .replace(/(\bBearer[ \t]+)[\w.~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/((?<![\w+.-])[a-z][\w+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s]*@/gi, "$1[REDACTED]@");
}
