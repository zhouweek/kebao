/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 从一致性 SQL 快照构建维格云仓储状态，保留全部原始表字段。
 */
import { MemoryRepository } from "./memory-repository.js";
import type { VikaSnapshot, RepositoryState } from "./vika-repository.js";

export function migrateSqlTables(sourceTables: VikaSnapshot["sourceTables"]): VikaSnapshot {
  const state = new MemoryRepository().exportState();
  for (const collection of Object.values(state)) collection.clear();
  const rows = (name: string) => sourceTables[name] ?? [];
  const map = (name: string) => state[name] as Map<string, unknown>;
  const tenantKey = (row: Record<string, unknown>) => `${row.organizationId}:${row.id}`;
  const index = (name: string) => new Map(rows(name).map((row) => [row.id, row]));
  const users = index("User"), courses = index("Course"), campuses = index("Campus"), classrooms = index("Classroom");
  for (const row of rows("Organization")) {
    map("organizations").set(String(row.id), row.code);
    map("organizationRecords").set(String(row.id), structuredClone(row));
  }
  const direct: Record<string, string> = {
    User: "users", AuthSession: "authSessions", PlatformAccount: "platformAccounts",
    PlatformSession: "platformSessions", PlatformAuditLog: "platformAudits",
    Booking: "bookings", Notification: "notifications", NotificationDelivery: "notificationDeliveries",
    AuditLog: "auditLogs", ScheduleSeries: "series", CoursePackage: "coursePackages",
    CoursePurchase: "coursePurchases", StudentCourseEntitlement: "studentEntitlements",
    CreditReservation: "creditReservations", CreditLedger: "creditLedgers",
    EntitlementValidityChange: "entitlementValidityChanges",
  };
  const global = new Set(["AuthSession", "PlatformAccount", "PlatformSession", "PlatformAuditLog"]);
  for (const [table, collection] of Object.entries(direct)) {
    for (const row of rows(table)) map(collection).set(global.has(table) ? String(row.id) : tenantKey(row), structuredClone(row));
  }
  for (const row of rows("User")) map("tenantAdminEmails").set(tenantKey(row), row.email ?? null);
  for (const row of rows("StudentGuardian")) {
    (state.guardians as Set<string>).add(`${row.organizationId}:${row.guardianId}:${row.studentId}`);
  }
  const resources: Record<string, string> = { Campus: "campuses", Classroom: "classrooms", Course: "courses", Student: "students" };
  for (const [table, resource] of Object.entries(resources)) {
    for (const row of rows(table)) {
      const item = { ...structuredClone(row), resource };
      map("masterData").set(`${row.organizationId}:${resource}:${row.id}`, item);
    }
  }
  for (const row of rows("User").filter((row) => row.role !== "ADMIN")) {
    const resource = row.role === "TEACHER" ? "teachers" : "guardians";
    // 基础资料响应只包含展示字段；认证哈希和微信身份只保留在 users 集合及私有归档。
    const item = Object.fromEntries([
      "id", "organizationId", "name", "phone", "email", "specialty", "remark",
      "isActive", "createdAt", "updatedAt",
    ].map((name) => [name, row[name]]));
    map("masterData").set(`${row.organizationId}:${resource}:${row.id}`, { ...structuredClone(item), resource });
  }
  for (const row of rows("Student")) {
    const links = rows("StudentGuardian").filter((link) => link.studentId === row.id && link.organizationId === row.organizationId)
      .map((link) => {
        const guardian = users.get(link.guardianId);
        if (!guardian || guardian.organizationId !== row.organizationId) throw new Error("学生监护人关联不完整");
        return { id: guardian.id, name: guardian.name, phone: guardian.phone ?? null, relationship: link.relationship, isPrimary: link.isPrimary };
      });
    const item = map("masterData").get(`${row.organizationId}:students:${row.id}`) as Record<string, unknown>;
    item.guardians = links;
    map("students").set(tenantKey(row), { ...structuredClone(row), guardianPhone: (links.find((link) => link.isPrimary) ?? links[0])?.phone ?? "" });
  }
  for (const row of rows("CourseSession")) {
    const course = courses.get(row.courseId), campus = campuses.get(row.campusId), teacher = users.get(row.teacherId);
    const classroom = row.classroomId ? classrooms.get(row.classroomId) : undefined;
    if (!course || !campus || !teacher || (row.classroomId && !classroom) ||
      [course, campus, teacher, classroom].some((ref) => ref && ref.organizationId !== row.organizationId)) {
      throw new Error("课次关联不完整或跨机构");
    }
    map("sessions").set(tenantKey(row), {
      ...structuredClone(row), courseName: course.name, campusName: campus.name,
      teacherName: teacher.name, classroomName: classroom?.name ?? null,
    });
  }
  validateState(state);
  return { state, sourceTables: structuredClone(sourceTables) };
}

function validateState(state: RepositoryState): void {
  const organizations = state.organizations as Map<string, unknown>;
  for (const collection of Object.values(state)) {
    if (!(collection instanceof Map)) continue;
    for (const value of collection.values()) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      if (row.organizationId && !organizations.has(String(row.organizationId))) throw new Error("记录引用不存在的机构");
    }
  }
  for (const row of (state.studentEntitlements as Map<string, Record<string, unknown>>).values()) {
    if (!Number.isInteger(row.totalCredits) || !Number.isInteger(row.remainingCredits) ||
      !Number.isInteger(row.reservedCredits) || Number(row.remainingCredits) < 0 ||
      Number(row.reservedCredits) < 0 || Number(row.reservedCredits) > Number(row.remainingCredits)) {
      throw new Error("原数据库权益余额不符合约束，停止迁移");
    }
  }
}
