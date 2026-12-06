import { AGENT_OBSERVABILITY_ENV_KEYS } from "./agent-observability.js";

const SECRET_NAME = /key|secret|token/i;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROVIDER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY", "CODEX_API_KEY", "PAPERCLIP_AI_PROVIDER_KEY",
  ...AGENT_OBSERVABILITY_ENV_KEYS,
]);
const IDENTITY_KEYS = ["PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY"];
// Paperclip's gh and git launchers in the shell fetch the run's GitHub credential with this capability.
const GITHUB_LAUNCHER_KEYS = ["PAPERCLIP_GITHUB_BROKER_TOKEN", "PAPERCLIP_GITHUB_BRIDGE_TOKEN"];
// Host keys a Codex shell may inherit when the launch env leaves them unset.
// Codex never reads Google ADC as model auth; the managed runtime leaves this
// key unset for Codex so tools such as sops reach the pod's workload identity.
// A launch env that sets it (including the "" blank) always wins.
// Remote targets (e.g. sandbox pods) run Codex with the target's own process
// env, which this host cannot see; there the key is listed whenever the launch
// env leaves it unset, so the target's value (if any) reaches the shell.
const AMBIENT_SHELL_KEYS = ["GOOGLE_APPLICATION_CREDENTIALS"];

/** Only resolved adapter configuration can opt a service secret into shell access.
 * The launch environment here is Paperclip-built, never ambient process.env;
 * only AMBIENT_SHELL_KEYS may come from inheritedEnvironment.
 * Return names only: values must stay out of provider config and argv.
 */
export function codexShellEnvironmentKeys(
  environment: Record<string, string>,
  configuredEnvironment: Record<string, unknown>,
  hasAgentIdentity: boolean,
  /** Env the Codex process inherits: the host env for local launches, or
   * "execution-target" when Codex runs on a remote target whose env is unknown here. */
  inheritedEnvironment?: Readonly<Record<string, string | undefined>> | "execution-target",
): string[] {
  const configuredSecrets = new Set(Object.entries(configuredEnvironment)
    .filter(([key, value]) => ENVIRONMENT_NAME.test(key) && typeof value === "string" && typeof environment[key] === "string"
      && !/^PAPERCLIP_(?:GITHUB_|RUNNER_|NATIVE_|ACPX_)/i.test(key)
      && SECRET_NAME.test(key) && !PROVIDER_ONLY_KEYS.has(key.toUpperCase()))
    .map(([key]) => key));
  return [...new Set([
    "PATH", "HOME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "CODEX_HOME",
    // Certificate-trust names stay inheritable even when the launch environment
    // does not carry them yet: sandboxes inject the values at execution time.
    "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
    ...Object.keys(environment).filter(key => ENVIRONMENT_NAME.test(key) && !PROVIDER_ONLY_KEYS.has(key.toUpperCase())
      && (key === "PAPERCLIP_API_KEY" || configuredSecrets.has(key) || !SECRET_NAME.test(key))),
    ...GITHUB_LAUNCHER_KEYS.filter(key => environment[key]),
    ...(hasAgentIdentity ? IDENTITY_KEYS : []),
    ...AMBIENT_SHELL_KEYS.filter(key => !(key in environment)
      && (inheritedEnvironment === "execution-target" || !!inheritedEnvironment?.[key])),
  ])].sort();
}
