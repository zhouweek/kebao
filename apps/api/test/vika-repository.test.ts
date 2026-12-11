import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../src/memory-repository.js";
import { VikaStore, createVikaRepository, decodeSnapshot, encodeSnapshot } from "../src/vika-repository.js";
import type { VikaSnapshot } from "../src/vika-repository.js";
import type { VikaRecord, VikaTable } from "../src/vika-client.js";

class Table implements VikaTable {
  rows = new Map<string, VikaRecord>();
  failNext = false;
  writeThenFail = false;
  async readAll() { return structuredClone([...this.rows.values()]); }
  async put(key: string, fields: Record<string, unknown>) {
    if (this.failNext) { this.failNext = false; throw new Error("模拟不可达"); }
    this.rows.set(key, { recordId: key, fields: { ...structuredClone(fields), "键": key } });
    if (this.writeThenFail) { this.writeThenFail = false; throw new Error("模拟响应丢失"); }
  }
}

class BatchTable extends Table {
  batches: Array<Array<{ key: string; fields: Record<string, unknown> }>> = [];
  async putMany(items: Array<{ key: string; fields: Record<string, unknown> }>) {
    this.batches.push(structuredClone(items));
    for (const item of items) await this.put(item.key, item.fields);
  }
}

function fixture() {
  const control = new Table(), chunks = new Table(), records = new Table();
  const store = new VikaStore(control, chunks, records);
  const memory = new MemoryRepository({
    organizations: [{ id: "bd", code: "BD" }],
    platformAccounts: [{ id: "platform", username: "superadmin", name: "超级管理员", passwordHash: "保留原哈希", isActive: true }],
  });
  const snapshot: VikaSnapshot = { state: memory.exportState(), sourceTables: { Organization: [{ id: "bd", code: "BD", createdAt: new Date("2026-09-01") }] } };
  return { control, chunks, records, store, snapshot };
}

describe("维格云持久化仓储", () => {
  it("保留 Date、Map、Set、平台密码哈希和原始字段", () => {
    const { snapshot } = fixture();
    const restored = decodeSnapshot(encodeSnapshot(snapshot));
    expect(restored).toEqual(snapshot);
    expect(restored.sourceTables.Organization?.[0]?.createdAt).toBeInstanceOf(Date);
    expect(restored.state.platformAccounts).toBeInstanceOf(Map);
    expect(restored.state.guardians).toBeInstanceOf(Set);
  });

  it("拒绝缺失集合的快照且不改变既有内存状态", () => {
    const memory = new MemoryRepository(), before = memory.exportState();
    const invalid = { ...before };
    delete invalid.users;
    expect(() => memory.importState(invalid)).toThrow("users");
    expect(memory.exportState()).toEqual(before);
  });

  it("未迁入数据库时拒绝启动", async () => {
    const { store } = fixture();
    await expect(store.load()).rejects.toThrow("禁止创建演示数据");
  });

  it("写入成功后新实例恢复相同机构和平台账号", async () => {
    const { store, snapshot } = fixture();
    await store.commit(snapshot, true);
    const repository = createVikaRepository(store, await store.load());
    await repository.createPlatformOrganization({ id: "new", code: "NEW", name: "新机构" });
    const restarted = createVikaRepository(store, await store.load());
    expect((await restarted.getPlatformOrganization("new"))?.name).toBe("新机构");
    expect((await restarted.findPlatformAccount("superadmin"))?.passwordHash).toBe("保留原哈希");
  });

  it("多分片快照通过单次批量调用写入备用槽", async () => {
    const control = new Table(), chunks = new BatchTable(), records = new Table();
    const store = new VikaStore(control, chunks, records);
    let seed = 1;
    const noise = Array.from({ length: 100_000 }, () => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return String.fromCharCode(33 + (seed % 90));
    }).join("");
    const snapshot = fixture().snapshot;
    snapshot.sourceTables.Organization![0]!.payload = noise;

    await store.commit(snapshot, true);

    expect(chunks.batches).toHaveLength(1);
    expect(chunks.batches[0]!.length).toBeGreaterThan(1);
    expect((await store.load()).sourceTables.Organization![0]!.payload).toBe(noise);
  });

  it("业务事务抛错时不持久化部分修改", async () => {
    const { store, snapshot } = fixture();
    await store.commit(snapshot, true);
    const repository = createVikaRepository(store, await store.load());
    await expect(repository.withTransaction(async () => {
      await repository.createPlatformOrganization({ id: "failed", code: "FAILED", name: "失败机构" });
      throw new Error("业务失败");
    })).rejects.toThrow("业务失败");
    expect(await repository.getPlatformOrganization("failed")).toBeUndefined();
    const restarted = createVikaRepository(store, await store.load());
    expect(await restarted.getPlatformOrganization("failed")).toBeUndefined();
  });

  it("串行执行并发创建相同机构编码，仅提交一次", async () => {
    const { store, snapshot } = fixture();
    await store.commit(snapshot, true);
    const repository = createVikaRepository(store, await store.load());
    const results = await Promise.allSettled(["one", "two"].map((id) =>
      repository.createPlatformOrganization({ id, code: "SAME", name: id }),
    ));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await repository.listPlatformOrganizations()).filter((row) => row.code === "SAME")).toHaveLength(1);
  });

  it("无写入时只读查询不克隆整库，也不进入持久化队列", async () => {
    const { snapshot } = fixture();
    const store = {
      load: vi.fn(),
      commit: vi.fn(),
    } as unknown as VikaStore;
    const repository = createVikaRepository(store, snapshot);
    const exportState = vi.spyOn(
      MemoryRepository.prototype,
      "exportState",
    );

    const [organization, account] = await Promise.all([
      repository.getPlatformOrganization("bd"),
      repository.findPlatformAccount("superadmin"),
    ]);

    expect(organization?.code).toBe("BD");
    expect(account?.passwordHash).toBe("保留原哈希");
    expect(exportState).not.toHaveBeenCalled();
    expect(store.commit).not.toHaveBeenCalled();
    exportState.mockRestore();
  });

  it("写入提交期间的读取等待提交完成，避免读到未提交状态", async () => {
    const { snapshot } = fixture();
    let releaseCommit!: () => void;
    let commitStarted!: () => void;
    const commitStartedPromise = new Promise<void>((resolve) => {
      commitStarted = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const store = {
      load: vi.fn(),
      commit: vi.fn(async () => {
        commitStarted();
        await commitGate;
      }),
    } as unknown as VikaStore;
    const repository = createVikaRepository(store, snapshot);
    const write = repository.createPlatformOrganization({
      id: "pending",
      code: "PENDING",
      name: "待提交机构",
    });
    await commitStartedPromise;

    let readCompleted = false;
    const read = repository.getPlatformOrganization("pending").then((value) => {
      readCompleted = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readCompleted).toBe(false);

    releaseCommit();
    await write;
    expect((await read)?.name).toBe("待提交机构");
  });

  it("公开演示账号会话只保存在内存，不提交完整维格云快照", async () => {
    const memory = new MemoryRepository({
      organizations: [{ id: "demo", code: "DEMO" }],
      users: [{
        id: "demo-parent",
        organizationId: "demo",
        role: "GUARDIAN",
        name: "演示家长",
        phone: "13800001099",
      }],
    });
    const snapshot: VikaSnapshot = {
      state: memory.exportState(),
      sourceTables: {},
    };
    const store = {
      load: vi.fn(),
      commit: vi.fn(),
    } as unknown as VikaStore;
    const repository = createVikaRepository(store, snapshot);
    const session = {
      id: "demo-session",
      userId: "demo-parent",
      organizationId: "demo",
      refreshTokenHash: "hash",
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      revokedAt: null,
    };

    await repository.createAuthSession(session);
    await repository.touchUserLastLogin("demo-parent", "demo", new Date());
    expect(await repository.getAuthSessionById(session.id)).toMatchObject({
      userId: "demo-parent",
      revokedAt: null,
    });
    expect(store.commit).not.toHaveBeenCalled();

    await repository.rotateAuthSession(
      session.id,
      "hash",
      "rotated",
      new Date("2027-02-01T00:00:00.000Z"),
    );
    await repository.revokeAuthSession(session.id);
    expect((await repository.getAuthSessionById(session.id))?.revokedAt).toBeInstanceOf(Date);
    expect(store.commit).not.toHaveBeenCalled();
  });

  it("分片失败不切换 manifest，下一次调用恢复旧提交", async () => {
    const { store, snapshot, chunks } = fixture();
    await store.commit(snapshot, true);
    const repository = createVikaRepository(store, await store.load());
    chunks.failNext = true;
    await expect(repository.createPlatformOrganization({ id: "failed", code: "FAILED", name: "失败" })).rejects.toMatchObject({ statusCode: 503 });
    expect(await repository.getPlatformOrganization("failed")).toBeUndefined();
  });

  it("manifest 成功但响应丢失时重新读取真实已提交状态", async () => {
    const { store, snapshot, control } = fixture();
    await store.commit(snapshot, true);
    const repository = createVikaRepository(store, await store.load());
    control.writeThenFail = true;
    await expect(repository.createPlatformOrganization({ id: "saved", code: "SAVED", name: "已提交" })).rejects.toMatchObject({ statusCode: 503 });
    expect((await repository.getPlatformOrganization("saved"))?.name).toBe("已提交");
  });

  it("快照损坏或丢失时明确拒绝恢复", async () => {
    const { store, snapshot, chunks } = fixture();
    await store.commit(snapshot, true);
    chunks.rows.get("A:0")!.fields["内容"] = "损坏";
    await expect(store.load()).rejects.toThrow("SHA-256");
    chunks.rows.delete("A:0");
    await expect(store.load()).rejects.toThrow("分片缺失");
  });

  it("已存在数据库禁止初始化覆盖", async () => {
    const { store, snapshot } = fixture();
    await store.commit(snapshot, true);
    await expect(store.commit(snapshot, true)).rejects.toThrow("禁止覆盖");
  });

  it("远端修订改变后拒绝旧状态提交", async () => {
    const { store, snapshot, control } = fixture();
    await store.commit(snapshot, true);
    const row = control.rows.get("manifest")!;
    const manifest = JSON.parse(String(row.fields["内容"]));
    manifest.revision += 1;
    row.fields["内容"] = JSON.stringify(manifest);
    await expect(store.commit(snapshot)).rejects.toThrow("其他实例");
  });
});
