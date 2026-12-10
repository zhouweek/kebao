/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 独立 BD 命名空间的真实维格云 API 与重启恢复验收。
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { VikaClient } from "./vika-client.js";
import { VikaStore, createVikaRepository } from "./vika-repository.js";
import { buildApp } from "./app.js";

const client = new VikaClient(process.env.VIKA_TOKEN ?? "");
const store = new VikaStore(
  client.table(process.env.VIKA_CONTROL_ID ?? ""),
  client.table(process.env.VIKA_CHUNKS_ID ?? ""),
  client.table(process.env.VIKA_RECORDS_ID ?? ""),
);
const baseline = await store.load();
assert.equal(process.env.VIKA_CONTROL_ID, "dstia4BZC6ZN3Q0AC5", "只允许在独立测试命名空间验收");
const organizations = baseline.sourceTables.Organization!;
const bd = organizations.find((row) => row.code === "BD")!;
assert.ok(bd);
const admin = baseline.sourceTables.User!.find((row) => row.organizationId === bd.id && row.role === "ADMIN")!;
const student = baseline.sourceTables.Student!.find((row) => row.organizationId === bd.id)!;
const course = baseline.sourceTables.Course!.find((row) => row.organizationId === bd.id)!;
const repository = createVikaRepository(store, baseline);
const app = buildApp(repository, { developmentIdentityEnabled: true, readinessCheck: () => store.checkReady() });
const headers = { "x-tenant-id": String(bd.id), "x-role": "ADMIN", "x-user-id": String(admin.id) };
const results: Array<{ name: string; passed: boolean }> = [];
const passed = (name: string) => results.push({ name, passed: true });

try {
  for (const url of ["/health", "/ready"]) {
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 200);
    passed(`${url} 健康验证`);
  }
  for (const resource of ["campuses", "classrooms", "courses", "teachers", "guardians", "students"]) {
    const response = await app.inject({ method: "GET", url: `/admin/${resource}`, headers });
    assert.equal(response.statusCode, 200);
    const items = response.json().data.items;
    assert.ok(Array.isArray(items));
    for (const row of items) {
      assert.equal(row.passwordHash, undefined);
      assert.equal(row.wechatOpenId, undefined);
    }
    passed(`${resource} 云端恢复及展示字段验证`);
  }
  assert.equal((await app.inject({ method: "GET", url: "/admin/students" })).statusCode, 401);
  passed("未认证请求拒绝");
  const created = await app.inject({
    method: "POST", url: "/admin/course-packages", headers,
    payload: { courseId: String(course.id), name: `维格云验收-${randomUUID()}`, creditCount: 2, validityMonths: 12, priceCents: 100, status: "ACTIVE" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const packageId = created.json().data.id;
  passed("真实云端新增课包提交");
  const key = `migration-${randomUUID()}`;
  const purchaseRequest = {
    method: "POST" as const, url: "/admin/course-package-purchases",
    headers: { ...headers, "idempotency-key": key },
    payload: { packageId, studentId: String(student.id), paidAmountCents: 100 },
  };
  const responses = await Promise.all([app.inject(purchaseRequest), app.inject(purchaseRequest)]);
  assert.ok(responses.every((response) => [200, 201].includes(response.statusCode)), responses.map((row) => row.body).join("\n"));
  assert.equal(responses[0]!.json().data.purchase.id, responses[1]!.json().data.purchase.id);
  passed("并发购课幂等");
  const fresh = createVikaRepository(store, await store.load());
  const purchased = await fresh.findCoursePurchaseByIdempotencyKey(String(bd.id), key);
  assert.ok(purchased);
  assert.equal((await fresh.getCoursePackage(String(bd.id), packageId))?.creditCount, 2);
  const entitlement = (await fresh.listStudentEntitlements(String(bd.id), { page: 1, pageSize: 100 })).items.find((row) => row.purchaseId === purchased.id)!;
  assert.equal(entitlement.totalCredits, 2);
  assert.equal(entitlement.remainingCredits, 2);
  const ledgers = await fresh.listCreditLedgers(String(bd.id), entitlement.id);
  assert.equal(ledgers.filter((row) => row.type === "PURCHASE").length, 1);
  passed("新实例从维格云恢复购课权益与唯一流水");
  const isolated = organizations.find((row) => row.id !== bd.id)!;
  assert.equal(await fresh.getCoursePackage(String(isolated.id), packageId), undefined);
  passed("多机构隔离");
  await assert.rejects(repository.withTransaction(async () => {
    await repository.createPlatformOrganization({ id: randomUUID(), code: "ROLLBACK_VERIFY", name: "回滚验收" });
    throw new Error("验收业务异常");
  }), /验收业务异常/);
  const recovered = createVikaRepository(store, await store.load());
  assert.ok(!(await recovered.listPlatformOrganizations()).some((row) => row.code === "ROLLBACK_VERIFY"));
  passed("真实云端事务异常不提交");
} finally {
  await app.close();
  // 仅恢复本次独立验收之前的测试状态，保持 SQL 迁移基线可复核。
  await store.commit(baseline);
  assert.deepEqual(await store.load(), baseline);
  passed("验收结束恢复独立测试基线");
}
await writeFile("specs/vika-migration/verification.json", JSON.stringify({
  date: new Date().toISOString(), namespace: "kebao_e2e", realVikaApi: true,
  total: results.length, passed: results.length, results,
}, null, 2) + "\n");
console.info(JSON.stringify({ total: results.length, passed: results.length, realVikaApi: true }));
