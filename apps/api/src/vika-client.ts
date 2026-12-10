/**
 * @Author 项目协作工程师
 * @Date 2026-12-10
 * @Desc 维格云私有表 API，限制请求频率并保留写入结果不确定的语义。
 */
export interface VikaRecord {
  recordId: string;
  fields: Record<string, unknown>;
}

export interface VikaTable {
  readAll(): Promise<VikaRecord[]>;
  put(key: string, fields: Record<string, unknown>): Promise<void>;
  putMany?(items: Array<{ key: string; fields: Record<string, unknown> }>): Promise<void>;
}

export class VikaClient {
  private nextRequestAt = 0;
  private requestTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly token: string, private readonly apiBase = "https://vika.cn/fusion/v1") {
    if (!token) throw new Error("VIKA_TOKEN 必填");
  }

  async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const execute = async (): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        const delay = Math.max(0, this.nextRequestAt - Date.now());
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        this.nextRequestAt = Date.now() + 1600;
        // 不输出请求凭据、响应中的原始业务数据或第三方错误正文。
        const response = await fetch(`${this.apiBase}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status === 429 && method === "GET" && attempt < 3) {
          // Other applications can share the same token quota. Reads may retry;
          // writes still use putMany's remote verification instead of blind retry.
          const retryAfter = Number(response.headers.get("retry-after"));
          this.nextRequestAt = Date.now() + Math.max(
            Math.min(Number.isFinite(retryAfter) ? retryAfter * 1000 : 0, 30000),
            2000 * 2 ** attempt,
          );
          await response.arrayBuffer();
          continue;
        }
        const result = await response.json() as { success?: boolean; code?: number; data?: T };
        if (!response.ok || !result.success || result.data === undefined) {
          throw new Error(`维格云请求失败：${method} HTTP ${response.status}，错误码 ${result.code ?? "未知"}`);
        }
        return result.data;
      }
    };
    const result = this.requestTail.then(execute, execute);
    this.requestTail = result.catch(() => undefined);
    return result;
  }

  table(id: string): VikaTable {
    if (!/^dst[A-Za-z0-9]+$/.test(id)) throw new Error("维格表 ID 格式不正确");
    const base = `/datasheets/${id}/records`;
    const readAll = async (): Promise<VikaRecord[]> => {
      const records: VikaRecord[] = [];
      for (let page = 1; page <= 100; page++) {
        const data = await this.request<{ records: VikaRecord[]; total: number }>(
          `${base}?fieldKey=name&pageSize=100&pageNum=${page}`,
        );
        if (!Array.isArray(data.records) || !Number.isInteger(data.total)) {
          throw new Error("维格云记录列表格式不正确");
        }
        records.push(...data.records);
        if (records.length >= data.total) return records;
      }
      throw new Error("维格表超过当前支持的 10000 条读取范围");
    };
    let index: Map<string, VikaRecord> | undefined;
    const reload = async () => {
      index = new Map();
      for (const row of await readAll()) {
        const key = row.fields["键"];
        if (typeof key !== "string" || !key) continue;
        if (index.has(key)) throw new Error("维格表存在重复业务键，停止写入");
        index.set(key, row);
      }
    };
    const putMany = async (items: Array<{ key: string; fields: Record<string, unknown> }>) => {
        if (!index) await reload();
        // 同一批只包含创建或更新，避免混用 POST/PATCH。
        for (const existing of [false, true]) {
        const group = items.filter((item) => index!.has(item.key) === existing);
        if (!group.length) continue;
        const expected = group.map((item) => ({ ...item.fields, "键": item.key }));
        try {
          const result = await this.request<{ records: VikaRecord[] }>(
            `${base}?fieldKey=name`, existing ? "PATCH" : "POST",
            { fieldKey: "name", records: group.map((item, position) => ({
              ...(existing ? { recordId: index!.get(item.key)!.recordId } : {}), fields: expected[position],
            })) },
          );
          if (result.records?.length !== group.length || result.records.some((row) => !row.recordId)) {
            throw new Error("维格云未确认全部记录写入");
          }
          for (let position = 0; position < group.length; position++) {
            index!.set(group[position]!.key, { recordId: result.records[position]!.recordId, fields: expected[position]! });
          }
        } catch (error) {
          // 超时后只核对远端，禁止盲目重试 POST 生成重复记录。
          index = undefined;
          await reload();
          for (let position = 0; position < group.length; position++) {
            const actual = index!.get(group[position]!.key)?.fields;
            if (!actual || Object.entries(expected[position]!).some(([name, value]) => actual[name] !== value)) throw error;
          }
        }
        }
    };
    return { readAll, put: (key, fields) => putMany([{ key, fields }]), putMany };
  }
}
