import { it } from "@decaf-ts/for-testing";
/* eslint-disable @typescript-eslint/no-unused-vars */
import {
  BaseModel,
  Context,
  PersistenceKeys,
  pk,
  table,
  tableName as getTableName,
} from "@decaf-ts/core";
import {
  ConflictError,
  InternalError,
  NotFoundError,
} from "@decaf-ts/db-decorators";
import { Model, model } from "@decaf-ts/decorator-validation";
import type { Constructor } from "@decaf-ts/decoration";
import type { MangoQuery } from "../../src/types";
import { CouchDBAdapter } from "../../src/adapter";
import { CouchDBKeys } from "../../src/constants";

@table("crud_helper_items")
@model()
class CrudHelperItem extends BaseModel {
  @pk()
  id!: string;
}

class TestAdapter extends CouchDBAdapter<any, any, Context<any>> {
  constructor() {
    super(
      {},
      "test-couchdb",
      `crud-helper-${Math.random().toString(36).slice(2)}`
    );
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

  persist(
    verb: "insert" | "update",
    tableName: Constructor<any>,
    id: any,
    model: Record<string, any>,
    write: () => Promise<any>,
    tableLabel?: string
  ) {
    return this.persistDocument(verb, tableName, id, model, write, tableLabel);
  }

  bulk(models: Record<string, any>[], write: () => Promise<any>) {
    return this.bulkPersistDocuments(models, write);
  }

  readDoc(tableName: Constructor<any>, id: any, read: (id: string) => Promise<any>) {
    return this.readDocument(tableName, id, read);
  }

  deleteDoc(
    tableName: Constructor<any>,
    id: any,
    read: (id: string) => Promise<any>,
    remove: (id: string, rev: string) => Promise<unknown>
  ) {
    return this.deleteDocument(tableName, id, read, remove);
  }
}

const modelTableName = getTableName(CrudHelperItem);
const qualifiedId = (id: string) =>
  `${modelTableName}${CouchDBKeys.SEPARATOR}${id}`;

describe("CouchDBAdapter CRUD protected helpers", () => {
  it("persistDocument assigns metadata on success and returns the model", async () => {
    const adapter = new TestAdapter();
    const model: Record<string, any> = { name: "A" };
    const result = await adapter.persist("insert", CrudHelperItem, "1", model, async () => ({
      ok: true,
      rev: "2-abc",
    }));
    expect(result).toBe(model);
    expect((result as any)[PersistenceKeys.METADATA]).toBe("2-abc");
  });

  it("persistDocument throws InternalError when the response is not ok", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.persist(
        "update",
        CrudHelperItem,
        "7",
        { name: "A" },
        async () => ({ ok: false }),
        "custom_label"
      )
    ).rejects.toThrow(
      "Failed to update doc id: 7 in table custom_label"
    );
    await expect(
      adapter.persist("insert", CrudHelperItem, "8", {}, async () => ({ ok: false }))
    ).rejects.toThrow(
      new RegExp(`Failed to insert doc id: 8 in table ${modelTableName}`)
    );
  });

  it("persistDocument normalizes thrown errors through parseError", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.persist("insert", CrudHelperItem, "1", {}, async () => {
        throw Object.assign(new Error("conflict"), { statusCode: 409 });
      })
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      adapter.persist("update", CrudHelperItem, "1", {}, async () => {
        throw "missing";
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("bulkPersistDocuments assigns metadata for every model", async () => {
    const adapter = new TestAdapter();
    const models = [{ a: 1 }, { b: 2 }];
    const result = await adapter.bulk(models, async () => [
      { ok: true, rev: "1-a" },
      { ok: true, rev: "2-b" },
    ]);
    expect(result).toBe(models);
    expect((result[0] as any)[PersistenceKeys.METADATA]).toBe("1-a");
    expect((result[1] as any)[PersistenceKeys.METADATA]).toBe("2-b");
  });

  it("bulkPersistDocuments aggregates per-document errors with index and reason", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.bulk([{}, {}, {}], async () => [
        { ok: true, rev: "1-a" },
        { ok: false, error: "conflict", reason: "exists" },
        { ok: false, error: "unauthorized" },
      ])
    ).rejects.toThrow(InternalError);
    await expect(
      adapter.bulk([{}, {}], async () => [
        { ok: true, rev: "1-a" },
        { ok: false, error: "conflict", reason: "exists" },
      ])
    ).rejects.toThrow("el 1: conflict - exists");
    await expect(
      adapter.bulk([{}, {}, {}], async () => [
        { ok: true, rev: "1-a" },
        { ok: false, error: "conflict", reason: "exists" },
        { ok: false, error: "unauthorized" },
      ])
    ).rejects.toThrow("el 2: unauthorized");
  });

  it("bulkPersistDocuments normalizes thrown errors through parseError", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.bulk([{}], async () => {
        throw Object.assign(new Error("missing"), { statusCode: 404 });
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("readDocument generates the document id and assigns metadata", async () => {
    const adapter = new TestAdapter();
    const read = jest.fn().mockResolvedValue({ _id: qualifiedId("1"), _rev: "5-x" });
    const result = await adapter.readDoc(CrudHelperItem, "1", read);
    expect(read).toHaveBeenCalledWith(qualifiedId("1"));
    expect((result as any)[PersistenceKeys.METADATA]).toBe("5-x");
  });

  it("readDocument normalizes read errors through parseError", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.readDoc(CrudHelperItem, "1", async () => {
        throw Object.assign(new Error("missing"), { statusCode: 404 });
      })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("deleteDocument reads the current revision, removes it, and assigns metadata", async () => {
    const adapter = new TestAdapter();
    const read = jest.fn().mockResolvedValue({ _id: qualifiedId("1"), _rev: "9-a" });
    const remove = jest.fn().mockResolvedValue({ ok: true });
    const result = await adapter.deleteDoc(CrudHelperItem, "1", read, remove);
    expect(read).toHaveBeenCalledWith(qualifiedId("1"));
    expect(remove).toHaveBeenCalledWith(qualifiedId("1"), "9-a");
    expect((result as any)[PersistenceKeys.METADATA]).toBe("9-a");
  });

  it("deleteDocument normalizes read/remove errors through parseError", async () => {
    const adapter = new TestAdapter();
    await expect(
      adapter.deleteDoc(
        CrudHelperItem,
        "1",
        async () => {
          throw Object.assign(new Error("missing"), { statusCode: 404 });
        },
        async () => ({})
      )
    ).rejects.toBeInstanceOf(NotFoundError);

    const conflict = new ConflictError("already decaf");
    await expect(
      adapter.deleteDoc(
        CrudHelperItem,
        "1",
        async () => ({ _rev: "9-a" }),
        async () => {
          throw conflict;
        }
      )
    ).rejects.toBe(conflict);
  });
});
