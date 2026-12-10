/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 将本机课宝数据库只读快照迁入已授权的维格云空间。
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { VikaClient } from "./vika-client.js";
import { VikaStore, encodeSnapshot } from "./vika-repository.js";
import { migrateSqlTables } from "./vika-migration.js";

const dateFields = new Set([
  "createdAt", "updatedAt", "lastLoginAt", "deletedAt", "expiresAt", "revokedAt",
  "birthDate", "startsAt", "endsAt", "bookingOpensAt", "bookingClosesAt", "cancelDeadlineAt",
  "readAt", "nextAttemptAt", "sentAt", "purchasedAt", "validFrom", "validUntil",
  "releasedAt", "consumedAt", "nextSettlementAttemptAt", "occurredAt",
  "previousValidUntil", "newValidUntil",
]);

export function extractDockerDatabase(database: string): Record<string, Array<Record<string, unknown>>> {
  if (!["kebao", "kebao_e2e"].includes(database)) throw new Error("仅允许迁移明确的本机课宝数据库");
  // 同一 SQL 语句内的所有子查询共享 PostgreSQL MVCC 快照。
  const tables = execFileSync("docker", ["exec", "kebao-postgres", "psql", "-U", "postgres",
    "-d", database, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c",
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"],
  { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  if (!tables.length || tables.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error("源表清单不正确");
  const query = "SELECT json_build_object(" + tables.map((name) =>
    `'${name}',(SELECT coalesce(json_agg(t),'[]'::json) FROM (SELECT * FROM "${name}") t)`,
  ).join(",") + ")";
  const text = execFileSync("docker", ["exec", "kebao-postgres", "psql", "-U", "postgres",
    "-d", database, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", query],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const result = JSON.parse(text) as Record<string, Array<Record<string, unknown>>>;
  for (const rows of Object.values(result)) {
    for (const row of rows) {
      for (const key of dateFields) {
        if (typeof row[key] === "string") {
          const date = new Date(row[key]);
          if (!Number.isFinite(date.getTime())) throw new Error(`源日期格式不正确：${key}`);
          row[key] = date;
        }
      }
    }
  }
  return result;
}

async function ensureTable(client: VikaClient, spaceId: string, name: string, names: string[]): Promise<string> {
  const { nodes } = await client.request<{ nodes: Array<{ name: string; type: string; id: string }> }>(
    `/spaces/${spaceId}/nodes`,
  );
  const matching = nodes.filter((node) => node.name === name && node.type === "Datasheet");
  if (matching.length > 1) throw new Error("目标空间存在重名表");
  let id = matching[0]?.id;
  if (!id) {
    const created = await client.request<{ id: string }>(`/spaces/${spaceId}/datasheets`, "POST", {
      name, description: "课宝私有数据库；仅课宝服务器写入，禁止手动改动提交控制和快照。",
      fields: names.map((field) => ({
        name: field, type: field === "内容" ? "Text" : "SingleText",
        property: field === "内容" ? null : { defaultValue: "" },
      })),
    });
    id = created.id;
  }
  if (!id || !/^dst[A-Za-z0-9]+$/.test(id)) throw new Error("维格云未确认建表");
  const { fields } = await client.request<{ fields: Array<{ name: string; type: string }> }>(`/datasheets/${id}/fields`);
  for (const name of names) {
    if (!fields.some((field) => field.name === name && field.type === (name === "内容" ? "Text" : "SingleText"))) {
      throw new Error(`维格表字段不兼容：${name}`);
    }
  }
  return id;
}

async function main() {
  const spaceId = process.env.VIKA_SPACE_ID;
  const token = process.env.VIKA_TOKEN;
  if (!token || !spaceId) throw new Error("请使用现有私有配置提供 VIKA_TOKEN 和 VIKA_SPACE_ID");
  const client = new VikaClient(token);
  const { spaces } = await client.request<{ spaces: Array<{ id: string; name: string; isAdmin: boolean }> }>("/spaces");
  if (!spaces.some((space) => space.id === spaceId && space.name === "kebao" && space.isAdmin)) throw new Error("目标必须是当前账号管理的 kebao 空间");
  const output = resolve(process.env.VIKA_MIGRATION_OUTPUT ?? "backups/private/vika-migration");
  await mkdir(output, { recursive: true, mode: 0o700 });
  for (const database of ["kebao", "kebao_e2e"]) {
    console.info(`${database}：提取本机一致性快照`);
    const source = extractDockerDatabase(database);
    const snapshot = migrateSqlTables(source);
    const localEncoded = encodeSnapshot(snapshot);
    await writeFile(`${output}/${database}-source.snapshot`, localEncoded, { mode: 0o600 });
    const controlId = await ensureTable(client, spaceId, `${database} · 提交控制`, ["键", "内容"]);
    const chunksId = await ensureTable(client, spaceId, `${database} · 数据库快照`, ["键", "版本", "内容"]);
    const recordsId = await ensureTable(client, spaceId, `${database} · 原始数据`, ["键", "实体", "原始ID", "机构ID", "内容"]);
    console.info(`${database}：私有表已核对，开始归档与提交`);
    const store = new VikaStore(client.table(controlId), client.table(chunksId), client.table(recordsId));
    const controls = await client.table(controlId).readAll();
    if (controls.some((row) => row.fields["键"] === "manifest")) {
      const existing = await store.load();
      if (!isDeepStrictEqual(existing, snapshot)) throw new Error(`${database} 已有不同数据，停止覆盖`);
    } else {
      await store.archiveSource(snapshot);
      await store.verifySource(snapshot);
      await store.commit(snapshot, true);
    }
    const restored = await store.load();
    if (!isDeepStrictEqual(restored, snapshot)) throw new Error("迁移后完整快照比对失败");
    const env = [
      "STORAGE_PROVIDER=vika", "VIKA_SINGLE_WRITER=true", `VIKA_TOKEN=${token}`,
      `VIKA_SPACE_ID=${spaceId}`, `VIKA_CONTROL_ID=${controlId}`, `VIKA_CHUNKS_ID=${chunksId}`, `VIKA_RECORDS_ID=${recordsId}`,
    ].join("\n") + "\n";
    await writeFile(`${output}/${database}.env`, env, { mode: 0o600 });
    const summary = {
      database, source: "本机 Docker", spaceId, controlId, chunksId, recordsId,
      tableCounts: Object.fromEntries(Object.entries(source).map(([name, rows]) => [name, rows.length])),
      snapshotSha256: createHash("sha256").update(localEncoded).digest("hex"), verified: true,
    };
    await writeFile(`${output}/${database}-verified.json`, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
    console.info(JSON.stringify(summary));
  }
  // 本机启动配置使用生产命名空间；不更改鉴权或微信凭据。
  if (process.env.VIKA_UPDATE_LOCAL_ENV === "true") {
    const filename = resolve(".env");
    let text = await readFile(filename, "utf8");
    const extra = await readFile(`${output}/kebao.env`, "utf8");
    for (const line of extra.trim().split("\n")) {
      const key = line.split("=")[0]!;
      const pattern = new RegExp(`^${key}=.*$`, "m");
      text = pattern.test(text) ? text.replace(pattern, () => line) : `${text.trimEnd()}\n${line}\n`;
    }
    await writeFile(filename, text, { mode: 0o600 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "未知错误";
    console.error(message.split(process.env.VIKA_TOKEN ?? "\0").join("[已隐藏]"));
    console.error("迁移未完成；不自动覆盖已提交数据。");
    process.exitCode = 1;
  });
}
