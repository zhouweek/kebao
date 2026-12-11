/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 单写入实例的维格云持久化仓储，manifest 为唯一提交点。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { serialize, deserialize } from "node:v8";
import { gzipSync, gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { DomainError } from "./domain.js";
import { MemoryRepository } from "./memory-repository.js";
import type { VikaTable } from "./vika-client.js";

export type RepositoryState = ReturnType<MemoryRepository["exportState"]>;
interface Manifest {
  format: 1;
  revision: number;
  slot: "A" | "B";
  parts: number;
  sha256: string;
}
export interface VikaSnapshot {
  state: RepositoryState;
  sourceTables: Record<string, Array<Record<string, unknown>>>;
}

export function encodeSnapshot(snapshot: VikaSnapshot): string {
  return gzipSync(serialize(snapshot)).toString("base64");
}

export function decodeSnapshot(encoded: string): VikaSnapshot {
  const snapshot = deserialize(gunzipSync(Buffer.from(encoded, "base64"), {
    maxOutputLength: 32 * 1024 * 1024,
  })) as VikaSnapshot;
  if (!snapshot?.state || !snapshot.sourceTables) throw new Error("快照结构不正确");
  // 一次性校验全部集合，避免损坏快照变成演示库。
  new MemoryRepository().importState(snapshot.state);
  return snapshot;
}

export class VikaStore {
  private manifest: Manifest | undefined;
  constructor(
    private readonly control: VikaTable,
    private readonly chunks: VikaTable,
    private readonly records: VikaTable,
  ) {}

  private async readManifest(): Promise<Manifest | undefined> {
    const rows = (await this.control.readAll()).filter((row) => row.fields["键"] === "manifest");
    if (rows.length > 1) throw new Error("维格云存在重复 manifest");
    if (!rows.length) return undefined;
    const value = JSON.parse(String(rows[0]!.fields["内容"])) as Manifest;
    if (value.format !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !["A", "B"].includes(value.slot) || !Number.isInteger(value.parts) ||
      value.parts < 1 || value.parts > 256 || !/^[a-f0-9]{64}$/.test(value.sha256)) {
      throw new Error("维格云 manifest 格式不正确");
    }
    return value;
  }

  async load(): Promise<VikaSnapshot> {
    const manifest = await this.readManifest();
    if (!manifest) throw new Error("维格云尚未迁入已提交数据库，禁止创建演示数据");
    const rows = await this.chunks.readAll();
    let encoded = "";
    for (let part = 0; part < manifest.parts; part++) {
      const matching = rows.filter((row) => row.fields["键"] === `${manifest.slot}:${part}`);
      if (matching.length !== 1 || matching[0]!.fields["版本"] !== String(manifest.revision) ||
        typeof matching[0]!.fields["内容"] !== "string") throw new Error("快照分片缺失、重复或版本不一致");
      encoded += matching[0]!.fields["内容"];
    }
    if (createHash("sha256").update(encoded).digest("hex") !== manifest.sha256) throw new Error("快照 SHA-256 校验失败");
    const snapshot = decodeSnapshot(encoded);
    this.manifest = manifest;
    return snapshot;
  }

  async checkReady(): Promise<void> {
    const current = await this.readManifest();
    if (!current || !this.manifest || current.revision !== this.manifest.revision ||
      current.sha256 !== this.manifest.sha256) throw new Error("维格云修订不一致，请停止其他写入实例");
  }

  async commit(snapshot: VikaSnapshot, initialize = false): Promise<void> {
    const encoded = encodeSnapshot(snapshot);
    const parts = Math.ceil(encoded.length / 20_000);
    if (parts > 256) throw new Error("数据库快照超过当前支持容量");
    const current = await this.readManifest();
    if (initialize) {
      if (current) throw new Error("目标命名空间已有数据库，禁止覆盖");
    } else if (!current || !this.manifest || current.revision !== this.manifest.revision ||
      current.sha256 !== this.manifest.sha256) throw new Error("发现其他实例写入，停止提交");
    const next: Manifest = {
      format: 1, revision: (current?.revision ?? 0) + 1,
      slot: current?.slot === "A" ? "B" : "A", parts,
      sha256: createHash("sha256").update(encoded).digest("hex"),
    };
    const pendingChunks = Array.from({ length: parts }, (_, part) => ({
      key: `${next.slot}:${part}`,
      fields: {
        "版本": String(next.revision), "内容": encoded.slice(part * 20_000, (part + 1) * 20_000),
      },
    }));
    if (this.chunks.putMany) {
      await this.chunks.putMany(pendingChunks);
    } else {
      for (const item of pendingChunks) await this.chunks.put(item.key, item.fields);
    }
    // 再次检查已观察到的竞争；本协议仍要求部署层保证唯一活动写入实例。
    const beforeSwitch = await this.readManifest();
    if (JSON.stringify(beforeSwitch) !== JSON.stringify(current)) throw new Error("提交期间远端状态发生变化");
    await this.control.put("manifest", { "内容": JSON.stringify(next) });
    this.manifest = next;
  }

  async archiveSource(snapshot: VikaSnapshot): Promise<void> {
    const pending: Array<{ key: string; fields: Record<string, unknown> }> = [];
    for (const [table, rows] of Object.entries(snapshot.sourceTables)) {
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const contents = JSON.stringify(row);
        const id = typeof row.id === "string" ? row.id : String(index);
        for (let part = 0; part < Math.max(1, Math.ceil(contents.length / 20_000)); part++) {
          pending.push({ key: `source:${table}:${id}:${part}`, fields: {
            "实体": table, "原始ID": id, "机构ID": String(row.organizationId ?? ""),
            "内容": contents.slice(part * 20_000, (part + 1) * 20_000),
          } });
        }
      }
    }
    for (let start = 0; start < pending.length; start += 10) {
      const batch = pending.slice(start, start + 10);
      if (this.records.putMany) await this.records.putMany(batch);
      else for (const item of batch) await this.records.put(item.key, item.fields);
    }
  }

  async verifySource(snapshot: VikaSnapshot): Promise<void> {
    const records = await this.records.readAll();
    for (const [table, rows] of Object.entries(snapshot.sourceTables)) {
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const id = typeof row.id === "string" ? row.id : String(index);
        const contents = JSON.stringify(row);
        for (let part = 0; part < Math.max(1, Math.ceil(contents.length / 20_000)); part++) {
          const key = `source:${table}:${id}:${part}`;
          const matches = records.filter((record) => record.fields["键"] === key);
          if (matches.length !== 1 || matches[0]!.fields["内容"] !== contents.slice(part * 20_000, (part + 1) * 20_000)) {
            throw new Error("原始 SQL 数据归档比对失败");
          }
        }
      }
    }
  }
}

export function createVikaRepository(store: VikaStore, initial: VikaSnapshot): MemoryRepository {
  const memory = new MemoryRepository();
  memory.importState(initial.state);
  const scope = new AsyncLocalStorage<boolean>();
  let tail: Promise<unknown> = Promise.resolve();
  let pendingWrites = 0;
  let uncertain = false;
  const internal = new Set(["exportState", "importState", "constructor"]);
  const demoUserIds = new Set(
    [...(initial.state.users as Map<string, {
      id?: string;
      name?: string;
      phone?: string | null;
    }>).values()]
      .filter((user) =>
        (user.name === "演示家长" && user.phone === "13800001099") ||
        (user.name === "演示教师" && user.phone === "13800002099"),
      )
      .map((user) => user.id)
      .filter((id): id is string => Boolean(id)),
  );
  const transientSessionIds = new Set<string>();
  const readOnly = new Set([
    "organizationExists",
    "isOrganizationActive",
    "listOrganizationIds",
    "getUserIdentity",
    "findAuthUserByOrganizationCodeAndPhone",
    "getAuthUser",
    "getAuthSessionById",
    "getAuthSessionByRefreshTokenHash",
    "findPlatformAccount",
    "getPlatformAccount",
    "getPlatformSessionById",
    "getPlatformSessionByRefreshTokenHash",
    "listPlatformOrganizations",
    "getPlatformOrganization",
    "listPlatformTenantAdmins",
    "listPlatformAudits",
    "isGuardianOfStudent",
    "listGuardianStudents",
    "listMasterData",
    "getMasterData",
    "listCoursePackages",
    "getCoursePackage",
    "findCoursePurchaseByIdempotencyKey",
    "listCoursePurchases",
    "listStudentEntitlements",
    "getStudentEntitlement",
    "listUsableStudentEntitlements",
    "getCoursePurchase",
    "getCreditReservationByBooking",
    "listExpiredCreditReservations",
    "listCreditLedgers",
    "listCreditLedgerPage",
    "listBookingCreditLedgers",
    "listEntitlementValidityChanges",
    "listSessions",
    "getSession",
    "getSeries",
    "listSeriesSessions",
    "getStudent",
    "listBookings",
    "listAdminBookings",
    "getBooking",
    "findBooking",
    "listGuardianIdsByStudentIds",
    "listNotifications",
    "getNotification",
    "getUserWechatOpenId",
    "listDueNotificationDeliveries",
    "getNotificationDelivery",
    "listAdminNotificationDeliveries",
    "listAuditLogs",
  ]);
  return new Proxy(memory, {
    get(target, property) {
      const method = Reflect.get(target, property);
      if (typeof method !== "function" || internal.has(String(property))) {
        return typeof method === "function" ? method.bind(target) : method;
      }
      return (...args: unknown[]) => {
        if (scope.getStore()) return method.apply(target, args);
        if (
          property === "createAuthSession" &&
          demoUserIds.has((args[0] as { userId?: string })?.userId ?? "")
        ) {
          transientSessionIds.add((args[0] as { id: string }).id);
          return method.apply(target, args);
        }
        if (
          (property === "rotateAuthSession" || property === "revokeAuthSession") &&
          transientSessionIds.has(String(args[0]))
        ) {
          return method.apply(target, args);
        }
        if (
          (property === "revokeAllUserSessions" || property === "touchUserLastLogin") &&
          demoUserIds.has(String(args[0]))
        ) {
          return method.apply(target, args);
        }
        if (readOnly.has(String(property))) {
          if (!uncertain && pendingWrites === 0) {
            return method.apply(target, args);
          }
          const invokeRead = async () => {
            if (uncertain) {
              const restored = await store.load();
              target.importState(restored.state);
              initial.sourceTables = restored.sourceTables;
              uncertain = false;
            }
            return method.apply(target, args);
          };
          const readResult = tail.then(invokeRead, invokeRead);
          tail = readResult.catch(() => undefined);
          return readResult;
        }
        pendingWrites += 1;
        const invoke = async () => {
          if (uncertain) {
            const restored = await store.load();
            target.importState(restored.state);
            initial.sourceTables = restored.sourceTables;
            uncertain = false;
          }
          const before = target.exportState();
          let value: unknown;
          try {
            value = await scope.run(true, () => method.apply(target, args));
          } catch (error) {
            target.importState(before);
            throw error;
          }
          const after = target.exportState();
          if (!isDeepStrictEqual(before, after)) {
            try {
              await store.commit({ state: after, sourceTables: initial.sourceTables });
            } catch {
              uncertain = true;
              target.importState(before);
              throw new DomainError("STORAGE_UNAVAILABLE", "维格云提交未确认，请稍后重试", 503);
            }
          }
          return value;
        };
        const result = tail.then(invoke, invoke);
        const tracked = result.finally(() => {
          pendingWrites -= 1;
        });
        tail = tracked.catch(() => undefined);
        return tracked;
      };
    },
  });
}
