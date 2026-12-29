import { it } from "@decaf-ts/for-testing";
/* eslint-disable @typescript-eslint/no-unused-vars */
import { ConflictError, InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import { Context } from "@decaf-ts/core";
import type { MangoQuery } from "../../src/types";
import type { Constructor } from "@decaf-ts/decoration";
import type { Model } from "@decaf-ts/decorator-validation";
import { CouchDBAdapter } from "../../src/adapter";

type RequestInitLike = {
  method: string;
  headers: Record<string, string>;
  body?: string;
};

type RequestCall = {
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
};

type RequestResponse = {
  status: number;
  json(): Promise<any>;
};

class TestAdapter extends CouchDBAdapter<any, any, Context<any>> {
  constructor(alias: string) {
    super({}, "test-couchdb", alias);
  }

  protected async index<M extends Model>(..._models: Constructor<M>[]) {
    return;
  }

  async raw<R, D extends boolean>(
    _rawInput: MangoQuery,
    _docsOnly: D,
    ..._args: any[]
  ): Promise<any> {
    throw new Error("not implemented");
  }

  async view<R>(
    _ddoc: string,
    _view: string,
    _options: Record<string, any>,
    ..._args: any[]
  ): Promise<any> {
    throw new Error("not implemented");
  }

  async create<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    _model: Record<string, any>,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async read<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async update<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    _model: Record<string, any>,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  async delete<M extends Model>(
    _clazz: Constructor<M>,
    _id: any,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    throw new Error("not implemented");
  }

  strict(
    docId: string,
    record: Record<string, any>,
    request: (path: string, init: RequestInitLike) => Promise<RequestResponse>
  ) {
    return this.strictConditionalUpdate(docId, record, request);
  }
}

const response = (status: number, body: any): RequestResponse => ({
  status,
  json: async () => body,
});

const clusterInfo = () => response(200, { cluster: { n: 3 } });

describe("CouchDBAdapter.strictConditionalUpdate", () => {
  it("advertises conditional update support for CouchDB-family adapters", () => {
    const adapter = new TestAdapter(
      "strict-conditional-" + Math.random().toString(36).slice(2)
    );
    expect(adapter.supportsConditionalUpdate()).toBe(true);
  });

  it("resolves concurrent CAS writes to one winner and rejects the stale loser", async () => {
    const adapter = new TestAdapter(
      "strict-conditional-" + Math.random().toString(36).slice(2)
    );
    let putCount = 0;
    const request = async (path: string, init: RequestInitLike) => {
      if (init.method === "GET" && path === "") return clusterInfo();
      putCount += 1;
      return putCount === 1
        ? response(201, { ok: true, rev: "2-winner" })
        : response(409, {
            error: "conflict",
            reason: "Document update conflict.",
          });
    };
    const settled = await Promise.allSettled([
      adapter.strict(
        "tasks__1",
        { _id: "tasks__1", _rev: "1-old", leaseOwner: "worker-a" },
        request
      ),
      adapter.strict(
        "tasks__1",
        { _id: "tasks__1", _rev: "1-old", leaseOwner: "worker-b" },
        request
      ),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictError);
    expect(putCount).toBe(2);
  });

  it("writes with write quorum and accepts HTTP 201 as committed", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    const calls: RequestCall[] = [];
    const record = { _id: "tasks__1", status: "running" };
    const result = await adapter.strict("tasks__1", record, async (path, init) => {
      calls.push({ path, method: init.method, headers: init.headers, body: init.body });
      if (init.method === "GET" && path === "")
        return clusterInfo();
      return response(201, { ok: true, rev: "2-committed" });
    });

    expect(result).toEqual({ ok: true, rev: "2-committed" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET ",
      "PUT tasks__1?w=3",
    ]);
    expect(calls[1].headers["Content-Type"]).toBe("application/json");
    expect(calls[1].body).toBe(JSON.stringify(record));
  });

  it("accepts an HTTP 202 write only when the quorum read-back matches its revision", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    const calls: RequestCall[] = [];
    const result = await adapter.strict(
      "tasks__1",
      { _id: "tasks__1" },
      async (path, init) => {
        calls.push({ path, method: init.method, headers: init.headers, body: init.body });
        if (init.method === "GET" && path === "") return clusterInfo();
        if (init.method === "PUT")
          return response(202, { ok: true, rev: "2-winner" });
        return response(200, { _id: "tasks__1", _rev: "2-winner" });
      }
    );

    expect(result).toEqual({ ok: true, rev: "2-winner" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET ",
      "PUT tasks__1?w=3",
      "GET tasks__1?r=3&conflicts=true",
    ]);
  });

  it("rejects an HTTP 202 write whose revision did not become the stored winner", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    await expect(
      adapter.strict("tasks__1", { _id: "tasks__1" }, async (path, init) => {
        if (init.method === "GET" && path === "") return clusterInfo();
        if (init.method === "PUT")
          return response(202, { ok: true, rev: "2-loser" });
        return response(200, { _id: "tasks__1", _rev: "2-winner" });
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("maps HTTP 409 to ConflictError", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    await expect(
      adapter.strict("tasks__1", { _id: "tasks__1" }, async (path, init) => {
        if (init.method === "GET" && path === "") return clusterInfo();
        return response(409, { error: "conflict", reason: "Document update conflict." });
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("maps HTTP 404 to NotFoundError", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    await expect(
      adapter.strict("tasks__missing", { _id: "tasks__missing" }, async (path, init) => {
        if (init.method === "GET" && path === "") return clusterInfo();
        return response(404, { error: "not_found", reason: "missing" });
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("maps unexpected Write responses to InternalError", async () => {
    const adapter = new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2));
    await expect(
      adapter.strict("tasks__1", { _id: "tasks__1" }, async (path, init) => {
        if (init.method === "GET" && path === "") return clusterInfo();
        return response(500, { error: "internal", reason: "boom" });
      })
    ).rejects.toBeInstanceOf(InternalError);
    await expect(
      new TestAdapter("strict-conditional-" + Math.random().toString(36).slice(2)).strict("tasks__1", { _id: "tasks__1" }, async (path, init) => {
        if (init.method === "GET" && path === "") return clusterInfo();
        return response(200, { ok: true, rev: "unexpected" });
      })
    ).rejects.toBeInstanceOf(InternalError);
  });
});
