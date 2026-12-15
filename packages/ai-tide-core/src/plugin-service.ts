import {
  forbidden,
  type OfficialPrivilege,
  type PluginContext,
  type PluginHostBridge,
  type PluginInstance,
  type PluginManifest,
  type PluginModule,
  type RpcCallContext,
  type RpcHandler,
} from "@hikoo-core/ai-law-contracts";
import type { ZodType } from "zod";
import { parseWithSchema } from "./schema.js";
import { KeyedSerialQueue } from "./storage.js";

const DEFAULT_QUEUE_KEY = "__default__";

export type PluginAccessRule =
  | "host"
  | "ownUi"
  | "trusted"
  | "plugin"
  | "public"
  | "member"
  | {
      readonly kind: "plugin";
      readonly allowPlugins?: readonly string[];
      readonly allowPrivileges?: readonly OfficialPrivilege[];
      readonly allowOwnUi?: boolean;
    }
  | ((caller: RpcCallContext | undefined, context: PluginContext) => boolean);

export interface RpcMethodSpec<TInput = Record<string, unknown>, TResult = unknown> {
  readonly access: PluginAccessRule;
  readonly capability?: string;
  readonly forbiddenMessage?: string;
  readonly input?: ZodType<TInput>;
  readonly serialize?: boolean;
  handler(input: TInput, caller: RpcCallContext | undefined): Promise<TResult> | TResult;
}

export interface PluginEventBus {
  emit(event: string, payload?: unknown): void;
  onTopic(topic: string, listener: (payload: unknown) => void): () => void;
  onOwn(event: string, listener: (payload: unknown) => void): () => void;
  dispose(): void;
}

export interface PluginServiceKit {
  readonly queue: KeyedSerialQueue;
  readonly events: PluginEventBus;
  rpc(defs: Record<string, RpcMethodSpec<any, any>>): Record<string, RpcHandler>;
  onDispose(cleanup: () => Promise<void> | void): void;
}

export function rpcMethod<TInput = Record<string, unknown>, TResult = unknown>(
  spec: RpcMethodSpec<TInput, TResult>,
): RpcMethodSpec<TInput, TResult> {
  return spec;
}

export function isCallerAllowed(
  access: PluginAccessRule,
  caller: RpcCallContext | undefined,
  context: PluginContext,
): boolean {
  if (typeof access === "function") {
    return Boolean(access(caller, context));
  }
  if (typeof access === "object") {
    const pluginAllowed =
      caller?.callerKind === "plugin" &&
      ((!access.allowPlugins && !access.allowPrivileges) ||
        Boolean(access.allowPlugins?.includes(caller.callerId)) ||
        Boolean(access.allowPrivileges?.some((priv) => caller.callerPrivileges?.includes(priv))));
    return (
      caller?.callerKind === "host" ||
      pluginAllowed ||
      (access.allowOwnUi === true &&
        caller?.callerKind === "ui" &&
        caller.callerId === context.pluginId)
    );
  }
  switch (access) {
    case "host":
      return caller?.callerKind === "host";
    case "ownUi":
      return (
        caller?.callerKind === "host" ||
        (caller?.callerKind === "ui" && caller.callerId === context.pluginId)
      );
    case "trusted":
      return (
        caller?.callerKind === "host" ||
        caller?.callerKind === "plugin" ||
        (caller?.callerKind === "ui" && caller.callerId === context.pluginId)
      );
    case "plugin":
      return caller?.callerKind === "host" || caller?.callerKind === "plugin";
    case "public":
      return true;
    case "member":
      return (
        caller?.callerKind === "member" &&
        caller.member?.ownerPluginId === context.pluginId
      );
  }
}

export function createRpcMethods(
  context: PluginContext,
  defs: Record<string, RpcMethodSpec<any, any>>,
  sharedQueue: KeyedSerialQueue = new KeyedSerialQueue(),
): Record<string, RpcHandler> {
  const methods: Record<string, RpcHandler> = Object.create(null);

  for (const [name, spec] of Object.entries(defs)) {
    methods[name] = async (params, caller) => {
      if (!isCallerAllowed(spec.access, caller, context)) {
        throw forbidden(
          spec.forbiddenMessage ?? `Caller is not allowed to invoke ${name}.`,
        );
      }
      const parsed = spec.input
        ? parseWithSchema(spec.input, params ?? {}, name)
        : (params ?? {});

      const run = () => Promise.resolve(spec.handler(parsed, caller));
      return spec.serialize ? sharedQueue.run(DEFAULT_QUEUE_KEY, run) : run();
    };
  }

  return methods;
}

export function createEventBus(host: PluginHostBridge, prefix: string): PluginEventBus {
  const cleanups = new Set<() => void>();
  let disposed = false;

  const onTopic = (topic: string, listener: (payload: unknown) => void): (() => void) => {
    if (disposed) return () => undefined;
    const off = host.onEvent(topic, listener);
    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      cleanups.delete(unsubscribe);
      off();
    };
    cleanups.add(unsubscribe);
    return unsubscribe;
  };

  return {
    emit(event, payload) {
      host.emitEvent(`${prefix}.${event}`, payload);
    },
    onTopic,
    onOwn(event, listener) {
      return onTopic(`${prefix}.${event}`, listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unsubscribe of [...cleanups]) {
        unsubscribe();
      }
      cleanups.clear();
    },
  };
}

/** Official plugins publish their derived capability methods through plugin.json. */
export function definePlugin(
  manifest: PluginManifest,
  setup: (
    context: PluginContext,
    kit: PluginServiceKit,
  ) => Promise<PluginInstance> | PluginInstance,
): PluginModule {
  return {
    manifest,
    async activate(context) {
      const queue = new KeyedSerialQueue();
      const events = createEventBus(context.host, context.pluginId);
      const disposers: Array<() => Promise<void> | void> = [];
      let disposed = false;

      const runDispose = async (primary?: () => Promise<void> | void) => {
        if (disposed) return;
        disposed = true;
        const errors: unknown[] = [];
        const steps: Array<() => Promise<void> | void> = [];
        if (primary) steps.push(primary);
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          steps.push(disposers[i]);
        }
        steps.push(() => events.dispose());

        for (const step of steps) {
          try {
            await step();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, `Errors disposing ${context.pluginId}.`);
      };

      const kit: PluginServiceKit = {
        queue,
        events,
        rpc: (defs) => createRpcMethods(context, defs, queue),
        onDispose(cleanup) {
          disposers.push(cleanup);
        },
      };

      let instance: PluginInstance;
      try {
        instance = await setup(context, kit);
      } catch (error) {
        await runDispose().catch(() => undefined);
        throw error;
      }

      const instanceDispose = instance.dispose?.bind(instance);
      return {
        ...instance,
        dispose: () => runDispose(instanceDispose),
      };
    },
  };
}
