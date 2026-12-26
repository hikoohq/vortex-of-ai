import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, type KeyObject } from "node:crypto";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition,
  forbidden,
  invalidArgument,
  type ProxyNodeSecret,
  type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import { generateMobileSigningKey, parseWithSchema, readJsonFile, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import type { ProxyAuthCredentials } from "@hikoo-core/ai-tide-core/net";
import { checkId, configDigest } from "@hikoo-core/ai-scroll-spec";
import type { BinaryCodeSignature } from "./harness-signature.js";
import { privateKey } from "./local-security.js";

type OAuthScope = "identity" | "gateway" | "host" | "market";

function oauthPath(scope: OAuthScope, id: string) {
  return "oauth/" + scope + "/" + checkId(id);
}

function secretSegment(value: unknown): string {
  if (typeof value !== "string" || !value || /[\x00\r\n/=]/.test(value))
    throw invalidArgument("Invalid secret key.");
  return value;
}

function mcpSecretPrefix(mcpId: string) {
  return "mcp/" + checkId(mcpId) + "/";
}

const externalGatewaySecretRef = (gatewayId: string) => `gateway/${checkId(gatewayId)}/apiKey`;

export function externalGatewayDestinationChanged(gatewayId: string) {
  return failedPrecondition("The external gateway destination changed. Enter its API key again in desktop settings.", {
    code: "GATEWAY_KEY_DESTINATION_CHANGED", gatewayId,
  });
}

export function harnessConfirmationKey(harnessId: string) {
  return "harness:" + harnessId;
}

export function legacyHarnessConfirmationKey(harnessId: string) {
  return "harness/" + harnessId;
}

export interface ConfirmedHarnessMeta {
  targetId: string;
  provider: string;
  entryPath: string;
  resolvedEntry: string;
  binarySha256?: string;
  codeSignature?: BinaryCodeSignature;
}

export function legacyHarnessDigest({ targetId, provider, entryPath, resolvedEntry }: ConfirmedHarnessMeta): string {
  return configDigest({ targetId, provider, entryPath, resolvedEntry });
}

function validHarnessMeta(meta: ConfirmedHarnessMeta | undefined, digest: string): meta is ConfirmedHarnessMeta {
  return !!meta && typeof meta.targetId === "string" && !!meta.targetId && typeof meta.provider === "string" && !!meta.provider &&
    [meta.entryPath, meta.resolvedEntry].every(path => typeof path === "string" && isAbsolute(path) && !path.includes("\0")) &&
    (meta.binarySha256 === undefined || (typeof meta.binarySha256 === "string" && /^[a-f0-9]{64}$/.test(meta.binarySha256))) &&
    (meta.codeSignature === undefined || (!!meta.binarySha256 && meta.codeSignature?.platform === "darwin" &&
      meta.codeSignature.scheme === "apple-codesign" && typeof meta.codeSignature.identifier === "string" && !!meta.codeSignature.identifier &&
      typeof meta.codeSignature.teamIdentifier === "string" && !!meta.codeSignature.teamIdentifier)) &&
    configDigest(meta) === digest;
}

type Envelope = { iv: string; tag: string; data: string };
type State = {
  secrets: Record<string, Envelope>;
  confirmed: Record<string, string>;
  confirmedHarnessMeta?: Record<string, ConfirmedHarnessMeta>;
  revokedLegacyHarnesses?: Record<string, true>;
  sessionOwners?: Record<string, string>;
};
const proxyNodePrefix = "proxy-node/";

function staleProxyNodeSecrets(state: State, retained: ReadonlySet<string>) {
  return Object.keys(state.secrets).filter(path => path.startsWith(proxyNodePrefix) && !retained.has(path.slice(proxyNodePrefix.length)));
}

export interface GatewayStatusEntry {
  gatewayId: string;
  confirmedDigest: string | null;
  apiKeyConfigured: boolean;
  subscriptionAuthorized: boolean;
}
export interface MasterKeyProvider {
  loadOrCreateKey(privateRoot: string): Promise<Buffer>;
}
const nonEmptyString = z.string().refine((v) => v.trim().length > 0, "Expected a non-empty string.");
const gatewayProxyCredential = z.string().refine(value => !/[\x00\r\n]/.test(value) && Buffer.byteLength(value) <= 255);
export const gatewayCommitSchema = z
  .object({
    gatewayId: hikooIdSchema,
    digest: nonEmptyString.optional(),
    apiKey: z.string().optional(),
    clearApiKey: z.boolean().optional(),
    managementKey: z.string().min(1).max(4096).refine(value => !/[\x00\r\n]/.test(value)).nullable().optional(),
    proxyAuth: z.strictObject({ username: gatewayProxyCredential, password: gatewayProxyCredential })
      .refine(({ username, password }) => Boolean(username || password)).nullable().optional(),
    userTags: z.array(z.string()).optional(),
  })
  .refine((v) => !(v.clearApiKey === true && v.apiKey), "Cannot set and clear API key in the same commit.");
type GatewayCommitInput = z.infer<typeof gatewayCommitSchema>;
const gatewayReadAuthorizedSchema = z.object({
  gatewayId: hikooIdSchema,
  expectedDigest: nonEmptyString.optional(),
});
export class SecretVault {
  private readonly queue = new SerialQueue();
  private constructor(
    private readonly key: Buffer,
    private readonly file: string,
    private state: State,
  ) {}
  static async open(root: string, provider?: MasterKeyProvider) {
    const key = await (provider ? provider.loadOrCreateKey(root) : privateKey(join(root, "vault.key"), true));
    if (key.length !== 32) throw failedPrecondition("Invalid vault master key.", { code: "VAULT_MASTER_KEY_INVALID" });
    const file = join(root, "vault.json");
    const raw = await readJsonFile<Partial<State>>(file, {});
    const state: State = {
      secrets: raw.secrets && typeof raw.secrets === "object" ? raw.secrets : {},
      confirmed: raw.confirmed && typeof raw.confirmed === "object" ? raw.confirmed : {},
      ...(raw.confirmedHarnessMeta && typeof raw.confirmedHarnessMeta === "object" && !Array.isArray(raw.confirmedHarnessMeta)
        ? { confirmedHarnessMeta: raw.confirmedHarnessMeta } : {}),
      ...(raw.revokedLegacyHarnesses && typeof raw.revokedLegacyHarnesses === "object" && !Array.isArray(raw.revokedLegacyHarnesses)
        ? { revokedLegacyHarnesses: raw.revokedLegacyHarnesses } : {}),
      ...(raw.sessionOwners && typeof raw.sessionOwners === "object" ? { sessionOwners: raw.sessionOwners } : {}),
    };
    return new SecretVault(key, file, state);
  }
  private mutate(fn: (next: State) => boolean): Promise<boolean>;
  private mutate(fn: (next: State) => void): Promise<void>;
  private mutate(fn: (next: State) => boolean | void) {
    return this.queue.run(async () => {
      const next = structuredClone(this.state);
      const result = fn(next);
      if (result === false) return false;
      await writeJsonAtomic(this.file, next);
      this.state = next;
      return result;
    });
  }
  private address(path: string, ctx: RpcCallContext, write: boolean) {
    const parts = path.split("/");
    if (parts.length !== 3) throw invalidArgument("Invalid secret key.");
    secretSegment(parts[2]);
    if (parts[0] === "mcp") {
      checkId(parts[1]);
      if (write && ctx.callerKind !== "host")
        throw forbidden("MCP credential changes require user authority.");
    } else if (parts[0] !== "plugins" || parts[1] !== ctx.callerId || ctx.callerKind !== "plugin")
      throw forbidden("Private plugin namespace.");
    return path;
  }
  private seal(path: string, value: unknown) {
    if (typeof value !== "string" || !value) throw invalidArgument("A nonempty secret value is required.");
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(path));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("base64");
    return { data, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  }
  private mobileSigningKey?: Promise<KeyObject>;
  private readonly mobileClientKeyQueue = new SerialQueue();

  getMobileSigningKey(): Promise<KeyObject> {
    return this.mobileSigningKey ??= this.loadMobileSigningKey("mobile/host-signing-key").catch(error => {
      this.mobileSigningKey = undefined;
      throw error;
    });
  }

  ensureMobileClientSigningKey(existingPkcs8B64?: string): Promise<KeyObject> {
    return this.mobileClientKeyQueue.run(() => this.loadMobileSigningKey("mobile/client-signing-key", existingPkcs8B64));
  }

  private async loadMobileSigningKey(path: string, existingPkcs8B64?: string): Promise<KeyObject> {
    const saved = Object.hasOwn(this.state.secrets, path) ? this.decrypt(path) : undefined;
    // A saved client key may already be registered with other runtimes.
    const encoded = saved ?? existingPkcs8B64;
    if (encoded !== undefined) {
      const der = Buffer.from(encoded, "base64");
      try {
        const key = createPrivateKey({ key: der, type: "pkcs8", format: "der" });
        if (key.asymmetricKeyType !== "ed25519") throw failedPrecondition("Invalid mobile signing key.");
        if (saved !== encoded) await this.storeSecret(path, encoded);
        return key;
      } finally { der.fill(0); }
    }
    const key = generateMobileSigningKey();
    const der = key.export({ type: "pkcs8", format: "der" });
    try {
      await this.storeSecret(path, der.toString("base64"));
      return key;
    } finally { der.fill(0); }
  }

  private storeSecret(path: string, value: unknown) {
    const sealed = this.seal(path, value);
    return this.mutate((s) => {
      s.secrets[path] = sealed;
    });
  }
  private eraseSecret(path: string) {
    return this.mutate((s) => {
      delete s.secrets[path];
    });
  }
  async set(path: string, value: string, ctx: RpcCallContext) {
    await this.storeSecret(this.address(path, ctx, true), value);
    return { key: path, configured: true };
  }
  async delete(path: string, ctx: RpcCallContext) {
    await this.eraseSecret(this.address(path, ctx, true));
    return true;
  }
  status(keys: string[], ctx: RpcCallContext) {
    return keys.map((key) => ({
      key,
      configured: Object.hasOwn(this.state.secrets, this.address(key, ctx, false)),
    }));
  }
  readOwn(path: string, ctx: RpcCallContext) {
    if (!path.startsWith("plugins/")) throw forbidden("Only a plugin may read its own credential.");
    return this.decrypt(this.address(path, ctx, false));
  }
  decrypt(path: string) {
    const e = this.state.secrets[path];
    if (!e) throw failedPrecondition("Credential not configured: " + path);
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(e.iv, "base64"));
    decipher.setAAD(Buffer.from(path));
    decipher.setAuthTag(Buffer.from(e.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(e.data, "base64")), decipher.final()]).toString("utf8");
  }
  hasProxyNodeAuth(id: string): boolean {
    return Object.hasOwn(this.state.secrets, proxyNodePrefix + checkId(id));
  }
  proxyNodeAuth(id: string): ProxyAuthCredentials | undefined {
    const secret = this.proxyNodeSecret(id);
    if (typeof secret?.username === "string" && typeof secret.password === "string")
      return { username: secret.username, password: secret.password };
  }
  setProxyNodeAuth(id: string, auth: ProxyAuthCredentials) {
    return this.storeSecret(proxyNodePrefix + checkId(id), JSON.stringify(auth));
  }
  proxyNodeSecret(id: string): ProxyNodeSecret | undefined {
    if (this.hasProxyNodeAuth(id)) return JSON.parse(this.decrypt(proxyNodePrefix + checkId(id)));
  }
  commitProxyNodeSecrets<T>(records: ReadonlyMap<string, ProxyNodeSecret | null>, publish: () => Promise<T>,
    retained?: ReadonlySet<string>): Promise<T> {
    if (!records.size && !retained) return publish();
    return this.queue.run(async () => {
      const previous = this.state;
      const stale = retained ? staleProxyNodeSecrets(previous, retained) : [];
      if (!records.size && !stale.length) return publish();
      const next = structuredClone(previous);
      for (const path of stale) delete next.secrets[path];
      for (const [id, secret] of records) {
        const path = proxyNodePrefix + checkId(id);
        if (secret === null) delete next.secrets[path];
        else next.secrets[path] = this.seal(path, JSON.stringify(secret));
      }
      await writeJsonAtomic(this.file, next);
      this.state = next;
      try {
        return await publish();
      } catch (error) {
        try { await writeJsonAtomic(this.file, previous); }
        catch { throw failedPrecondition("Routing save failed and the Vault could not be restored."); }
        this.state = previous;
        throw error;
      }
    });
  }
  pruneProxyNodeSecrets(ids: ReadonlySet<string>) {
    return this.mutate(next => {
      const stale = staleProxyNodeSecrets(next, ids);
      if (!stale.length) return false;
      for (const path of stale) delete next.secrets[path];
    });
  }
  legacyDefaultProxyRecord(): string | undefined {
    const key = "plugins/hikoo.gate-of-ai/proxy:_default";
    if (Object.hasOwn(this.state.secrets, key)) return this.decrypt(key);
  }
  mcpSecretsStatus(mcpId: string, keys: unknown[]) {
    const prefix = mcpSecretPrefix(mcpId);
    return keys.map((rawKey) => {
      const key = secretSegment(rawKey);
      return { key, configured: Object.hasOwn(this.state.secrets, prefix + key) };
    });
  }
  async mcpSecretSet(mcpId: string, key: string, value: unknown) {
    await this.storeSecret(mcpSecretPrefix(mcpId) + secretSegment(key), value);
    return { mcpId, key, configured: true as const };
  }
  async mcpSecretDelete(mcpId: string, key: unknown) {
    await this.eraseSecret(mcpSecretPrefix(mcpId) + secretSegment(key));
    return true;
  }
  mcpSecretRead(mcpId: string, key: string) {
    return { mcpId, key, value: this.decrypt(mcpSecretPrefix(mcpId) + secretSegment(key)) };
  }
  externalGatewayKeyStatus(gatewayId: string, digest: string) {
    const secretRef = externalGatewaySecretRef(gatewayId);
    const stored = Object.hasOwn(this.state.secrets, secretRef);
    const destinationChanged = stored && this.state.confirmed[secretRef] !== digest;
    return { gatewayId, secretRef, configured: stored && !destinationChanged, destinationChanged };
  }
  externalGatewayKey(gatewayId: string, digest: string): string | undefined {
    const { secretRef, configured, destinationChanged } = this.externalGatewayKeyStatus(gatewayId, digest);
    if (destinationChanged) throw externalGatewayDestinationChanged(gatewayId);
    if (configured) return this.decrypt(secretRef);
  }
  async setExternalGatewayKey(gatewayId: string, digest: string, value: string) {
    const secretRef = externalGatewaySecretRef(gatewayId);
    await this.confirm(secretRef, digest, { [secretRef]: value });
    return { gatewayId, secretRef, configured: true as const, destinationChanged: false as const };
  }
  async deleteExternalGatewayKey(gatewayId: string) {
    const secretRef = externalGatewaySecretRef(gatewayId);
    await this.mutate(state => {
      delete state.secrets[secretRef];
      delete state.confirmed[secretRef];
    });
    return true as const;
  }
  oauthSet(scope: OAuthScope, id: string, value: string) {
    const path = oauthPath(scope, id);
    const sealed = this.seal(path, value);
    return this.mutate(s => { s.secrets[path] = sealed; });
  }
  oauthRead(scope: OAuthScope, id: string) {
    return this.decrypt(oauthPath(scope, id));
  }
  oauthHas(scope: OAuthScope, id: string) {
    return Object.hasOwn(this.state.secrets, oauthPath(scope, id));
  }
  oauthDelete(scope: OAuthScope, id: string) {
    const path = oauthPath(scope, id);
    return this.mutate(s => { delete s.secrets[path]; });
  }
  confirm(key: string, digest: string, values: Record<string, string> = {}) {
    const sealed = Object.fromEntries(Object.entries(values).map(([path, v]) => [path, this.seal(path, v)]));
    return this.mutate((s) => {
      Object.assign(s.secrets, sealed);
      s.confirmed[key] = digest;
    });
  }
  sessionOwner(key: string) {
    return this.state.sessionOwners?.[key];
  }
  async claimSession(key: string, caller: string) {
    if (this.sessionOwner(key) === caller) return;
    await this.mutate((state) => {
      const owners = (state.sessionOwners ??= {});
      if (owners[key] && owners[key] !== caller) throw forbidden("Native session belongs to another caller.");
      owners[key] = caller;
    });
  }
  forgetMcp(id: string) {
    const prefix = mcpSecretPrefix(id);
    return this.mutate((s) => {
      for (const k of Object.keys(s.secrets)) if (k.startsWith(prefix)) delete s.secrets[k];
      for (const k of Object.keys(s.confirmed)) if (k.startsWith(id + "/")) delete s.confirmed[k];
    });
  }
  confirmedHarness(id: string) {
    const key = harnessConfirmationKey(id);
    const digest = this.state.confirmed[key];
    if (typeof digest !== "string") return undefined;
    const meta = this.state.confirmedHarnessMeta?.[key];
    return { digest, meta: validHarnessMeta(meta, digest) ? structuredClone(meta) : undefined };
  }
  legacyHarnessConfirmationState(id: string, digest?: string) {
    if (this.state.revokedLegacyHarnesses?.[id] === true) return "pending";
    return this.confirmationState(legacyHarnessConfirmationKey(id), digest);
  }
  confirmHarness(id: string, digest: string, meta: ConfirmedHarnessMeta, expectedPreviousDigest?: string) {
    const key = harnessConfirmationKey(id), legacy = legacyHarnessConfirmationKey(id);
    return this.mutate(s => {
      if (expectedPreviousDigest !== undefined && s.confirmed[key] !== expectedPreviousDigest) return false;
      s.confirmed[key] = digest;
      (s.confirmedHarnessMeta ??= {})[key] = structuredClone(meta);
      if (s.revokedLegacyHarnesses) delete s.revokedLegacyHarnesses[id];
      if (s.confirmed[legacy] === legacyHarnessDigest(meta)) delete s.confirmed[legacy];
      return true;
    });
  }
  migrateLegacyHarness(id: string, digest: string, meta: ConfirmedHarnessMeta) {
    const key = harnessConfirmationKey(id), legacy = legacyHarnessConfirmationKey(id);
    return this.mutate(s => {
      if (s.revokedLegacyHarnesses?.[id] === true || Object.hasOwn(s.confirmed, key) || s.confirmed[legacy] !== legacyHarnessDigest(meta)) return false;
      s.confirmed[key] = digest;
      (s.confirmedHarnessMeta ??= {})[key] = structuredClone(meta);
      delete s.confirmed[legacy];
      return true;
    });
  }
  forgetHarness(id: string, expectedLegacyDigest?: string) {
    const key = harnessConfirmationKey(id), legacy = legacyHarnessConfirmationKey(id);
    return this.mutate((s) => {
      delete s.confirmed[key];
      if (s.confirmedHarnessMeta) delete s.confirmedHarnessMeta[key];
      // Legacy keys share the MCP namespace, so revoke the Harness without deleting an ambiguous digest.
      (s.revokedLegacyHarnesses ??= {})[id] = true;
      if (expectedLegacyDigest !== undefined && s.confirmed[legacy] === expectedLegacyDigest) delete s.confirmed[legacy];
    });
  }
  confirmationState(key: string, digest?: string): "granted" | "pending" | "changed" {
    if (!Object.hasOwn(this.state.confirmed, key)) return "pending";
    return this.state.confirmed[key] === digest ? "granted" : "changed";
  }
  permits(key: string, digest: string) {
    return this.confirmationState(key, digest) === "granted";
  }
  private gatewayConfirmKey(ownerPluginId: string, gatewayId: string) {
    return "gw:" + ownerPluginId + "/" + checkId(gatewayId);
  }
  private gatewaySecretPath(ownerPluginId: string, gatewayId: string) {
    return "plugins/" + ownerPluginId + "/" + checkId(gatewayId);
  }
  private isSubscriptionAuthorized(gatewayId: string) {
    if (!this.oauthHas("gateway", gatewayId)) return false;
    try {
      const { accessToken, refreshToken, expiresAt, scopeMissing } = JSON.parse(this.oauthRead("gateway", gatewayId));
      const expired = typeof expiresAt === "string" && Date.parse(expiresAt) <= Date.now();
      return typeof accessToken === "string" && !!accessToken.trim() && scopeMissing !== true &&
        (!expired || (typeof refreshToken === "string" && !!refreshToken.trim()));
    } catch { return false; }
  }
  gatewayStatus(ownerPluginId: string, gatewayIds: string[]): Promise<GatewayStatusEntry[]> {
    const ids = gatewayIds.map((raw) => {
      try { return checkId(raw); } catch { throw invalidArgument("Invalid gatewayId: " + String(raw)); }
    });
    return this.queue.run(async () =>
      ids.map((gatewayId) => {
        const confirmKey = this.gatewayConfirmKey(ownerPluginId, gatewayId);
        const secretPath = this.gatewaySecretPath(ownerPluginId, gatewayId);
        return {
          gatewayId,
          confirmedDigest: Object.hasOwn(this.state.confirmed, confirmKey) ? this.state.confirmed[confirmKey] : null,
          apiKeyConfigured: Object.hasOwn(this.state.secrets, secretPath),
          subscriptionAuthorized: this.isSubscriptionAuthorized(gatewayId),
        };
      }),
    );
  }
  async gatewayCommit(ownerPluginId: string, input: GatewayCommitInput): Promise<GatewayStatusEntry> {
    const { gatewayId } = input;
    const confirmKey = this.gatewayConfirmKey(ownerPluginId, gatewayId);
    const secretPath = this.gatewaySecretPath(ownerPluginId, gatewayId);
    const namespace = `plugins/${ownerPluginId}/`;
    const records = [
      [secretPath, input.clearApiKey ? null : input.apiKey || undefined],
      [`${namespace}management-key:${gatewayId}`, input.managementKey],
      [`${namespace}proxy:${gatewayId}`, input.proxyAuth ? JSON.stringify(input.proxyAuth) : input.proxyAuth],
    ] as const;
    const changes = records.map(([path, value]) => [path, typeof value === "string" ? this.seal(path, value) : value] as const);
    let result!: GatewayStatusEntry;
    await this.mutate((s) => {
      for (const [path, value] of changes) {
        if (value === null) delete s.secrets[path];
        else if (value !== undefined) s.secrets[path] = value;
      }
      // Older gateway releases still read this status field.
      if (input.digest !== undefined) s.confirmed[confirmKey] = input.digest;
      result = {
        gatewayId,
        confirmedDigest: s.confirmed[confirmKey] ?? null,
        apiKeyConfigured: Object.hasOwn(s.secrets, secretPath),
        subscriptionAuthorized: this.isSubscriptionAuthorized(gatewayId),
      };
    });
    return result;
  }
  async gatewayRevokeConfirmation(ownerPluginId: string, rawGatewayId: string): Promise<boolean> {
    const gatewayId = checkId(rawGatewayId);
    const confirmKey = this.gatewayConfirmKey(ownerPluginId, gatewayId);
    await this.mutate((s) => {
      delete s.confirmed[confirmKey];
    });
    return true;
  }
  async gatewayForget(ownerPluginId: string, rawGatewayId: string): Promise<boolean> {
    const gatewayId = checkId(rawGatewayId);
    const confirmKey = this.gatewayConfirmKey(ownerPluginId, gatewayId);
    const secretPath = this.gatewaySecretPath(ownerPluginId, gatewayId);
    await this.mutate((s) => {
      delete s.confirmed[confirmKey];
      delete s.secrets[secretPath];
      delete s.secrets[oauthPath("gateway", gatewayId)];
    });
    return true;
  }
  gatewayReadAuthorized(
    ownerPluginId: string,
    rawInput: { gatewayId: string; expectedDigest?: string },
  ): Promise<{ authorized: true; apiKeyConfigured: boolean; apiKey?: string }> {
    const input = parseWithSchema(gatewayReadAuthorizedSchema, rawInput, "gateway.readAuthorized");
    const { gatewayId, expectedDigest } = input;
    const secretPath = this.gatewaySecretPath(ownerPluginId, gatewayId);
    return this.queue.run(async () => {
      const apiKeyConfigured = Object.hasOwn(this.state.secrets, secretPath);
      if (apiKeyConfigured && expectedDigest !== undefined &&
          this.state.confirmed[this.gatewayConfirmKey(ownerPluginId, gatewayId)] !== expectedDigest) {
        throw failedPrecondition("The gateway destination changed. Enter its API key again.", { code: "GATEWAY_KEY_DESTINATION_CHANGED" });
      }
      const apiKey = apiKeyConfigured ? this.decrypt(secretPath) : undefined;
      return {
        authorized: true as const,
        apiKeyConfigured,
        ...(apiKey !== undefined ? { apiKey } : {}),
      };
    });
  }
}
