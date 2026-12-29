import { busy, failedPrecondition, invalidArgument, type MountedTargetEnvironment, type MountedTargetLeaseInfo,
  type RemoteLeaseForceReleaseInput } from "@hikoo-core/ai-law-contracts";
import { parseWithSchema, z } from "@hikoo-core/ai-tide-core";

export function deviceLeaseInput(input: Record<string, unknown>) {
  return parseWithSchema(z.object({ action: z.enum(["list", "acquire", "release"]),
    deviceIds: z.array(z.string().min(1).max(256)).max(32).optional() }), input);
}

type LeaseHolder = Omit<MountedTargetLeaseInfo, "acquiredAt" | "expiresAt">;
type Lease = { holder: LeaseHolder; acquired: number; expires: number; nested?: Lease; turn?: AbortSignal };
const ttl = 60_000;

export class RemoteDeviceLeaseTable {
  private readonly leases = new Map<string, Lease>();
  private lastAcquired = 0;

  constructor(private readonly changed: () => void = () => {}) {}

  private active(id: string, now = Date.now()) {
    const lease = this.leases.get(id);
    if (lease?.turn && !lease.turn.aborted) lease.expires = now + ttl;
    if (lease && lease.expires <= now) {
      if (lease.nested && lease.nested.expires > now) this.leases.set(id, lease.nested);
      else this.leases.delete(id);
      this.changed();
    } else if (lease?.nested && lease.nested.expires <= now) {
      delete lease.nested;
      this.changed();
    }
    return this.leases.get(id);
  }

  private info(lease: Lease): MountedTargetLeaseInfo {
    return { ...lease.holder, acquiredAt: new Date(lease.acquired).toISOString(), expiresAt: new Date(lease.expires).toISOString() };
  }

  describe(targets: MountedTargetEnvironment[]) {
    return targets.map(target => {
      const lease = this.active(target.id);
      return lease ? { ...target, lease: this.info(lease.nested ?? lease) } : target;
    });
  }

  acquire(targets: MountedTargetEnvironment[], ids: string[], holder: LeaseHolder, turn?: AbortSignal) {
    const now = Date.now();
    const requested = [...new Set(ids)].map(id => {
      const target = targets.find(row => row.id === id);
      if (!target) throw invalidArgument("Unknown mounted device: " + id);
      if (target.state === "offline" || target.state === "unauthorized")
        throw failedPrecondition("The mounted device is unavailable: " + target.name);
      const active = target.exclusive ? this.active(id, now) : undefined;
      const visible = active?.nested ?? active;
      const sameSeat = active?.holder.mode === "seat" && active.holder.hubHostId === holder.hubHostId &&
        active.holder.workspaceId === holder.workspaceId && active.holder.memberId === holder.memberId;
      const existing = visible?.holder.holderKey === holder.holderKey ? visible : undefined;
      if (active && !existing && (!sameSeat || active.nested || holder.mode === "seat")) {
        throw busy("The mounted device is in use: " + target.name, {
          code: "DEVICE_BUSY", deviceId: id, lease: this.info(active.nested ?? active),
        });
      }
      return { target, active, existing };
    });
    let changed = false;
    for (const { target, active, existing } of requested) {
      if (!target.exclusive) continue;
      if (existing) {
        existing.expires = now + ttl;
        continue;
      }
      const acquired = this.lastAcquired = Math.max(now, this.lastAcquired + 1);
      const lease = { holder, acquired, expires: now + ttl, turn };
      if (active) active.nested = lease;
      else this.leases.set(target.id, lease);
      changed = true;
    }
    if (changed) {
      turn?.addEventListener("abort", () => this.release(holder.holderKey), { once: true });
      this.changed();
    }
    return this.describe(requested.map(row => row.target));
  }

  renew(holderKey: string) {
    const now = Date.now();
    for (const id of this.leases.keys()) {
      const lease = this.active(id, now);
      for (const current of [lease, lease?.nested]) if (current?.holder.holderKey === holderKey) current.expires = now + ttl;
    }
  }

  release(holderKey: string, ids?: readonly string[]) {
    let released = false;
    for (const id of ids ?? this.leases.keys()) {
      const lease = this.active(id);
      if (lease?.holder.holderKey === holderKey) {
        if (lease.nested) this.leases.set(id, lease.nested);
        else this.leases.delete(id);
        released = true;
      } else if (lease?.nested?.holder.holderKey === holderKey) {
        delete lease.nested;
        released = true;
      }
    }
    if (released) this.changed();
    return released;
  }

  forceRelease({ deviceId, expectedHolderKey, expectedAcquiredAt }: RemoteLeaseForceReleaseInput) {
    const current = this.active(deviceId);
    const lease = current && this.info(current.nested ?? current);
    if ((expectedHolderKey !== undefined && lease?.holderKey !== expectedHolderKey) ||
        (expectedAcquiredAt !== undefined && lease?.acquiredAt !== expectedAcquiredAt)) return { stale: true };
    if (current && lease?.mode === "task") {
      // The interrupted command drops its reservation after the process stops.
      this.leases.set(deviceId, current.nested ?? current);
    } else if (lease) {
      this.leases.delete(deviceId);
      this.changed();
    }
    return { lease };
  }
}
