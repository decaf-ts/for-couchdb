import { it } from "@decaf-ts/for-testing";
/* eslint-disable @typescript-eslint/no-unused-vars */
import {
  CONDITIONAL_UPDATE_GUARD,
  Context,
  pk,
  table,
  column,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import { ConflictError, OperationKeys } from "@decaf-ts/db-decorators";
import { Model, model, type ModelArg } from "@decaf-ts/decorator-validation";
import { Logging } from "@decaf-ts/logging";
import type { Constructor } from "@decaf-ts/decoration";
import type { MangoQuery } from "../../src/types";
import { CouchDBAdapter } from "../../src/adapter";
import { CouchDBRepository } from "../../src/repository";

@table("conditional_repo_items")
@model()
class ConditionalRepoItem extends Model {
  @pk()
  id!: string;

  @column()
  status!: string;

  constructor(arg?: ModelArg<ConditionalRepoItem>) {
    super(arg);
  }
}

class GuardTestAdapter extends CouchDBAdapter<any, any, Context<any>> {
  reads: string[] = [];
  stored: Record<string, any> = {};

  constructor() {
    super({}, "test-couchdb", `guard-repo-${Math.random().toString(36).slice(2)}`);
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
    id: any,
    ..._args: any[]
  ): Promise<Record<string, any>> {
    this.reads.push(String(id));
    return { ...this.stored };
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
}

class GuardTestRepository extends CouchDBRepository<any, any> {
  prepare(model: any, ...args: any[]) {
    return this.updatePrefix(model, ...args);
  }
}

const ctx = (guard: ConditionalUpdateGuard) =>
  new Context().accumulate({
    logger: Logging.get(),
    operation: OperationKeys.UPDATE,
    ignoreValidation: true,
    [CONDITIONAL_UPDATE_GUARD]: guard,
  } as any);

describe("CouchDBRepository conditional update prefix", () => {
  it("evaluates the guard against the freshly stored record and rejects conflicts", async () => {
    const adapter = new GuardTestAdapter();
    const stored = new ConditionalRepoItem({ id: "1", status: "pending" } as any);
    adapter.stored = { ...stored };
    const repo = new GuardTestRepository(adapter as any, ConditionalRepoItem, true);
    const candidate = new ConditionalRepoItem({ id: "1", status: "running" } as any);
    const seen: any[] = [];

    await expect(
      repo.prepare(
        candidate,
        ctx((record: any) => {
          seen.push(record);
          return record?.status === "running";
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(adapter.reads).toEqual(["1"]);
    expect(seen).toHaveLength(1);
    expect(seen[0].status).toBe("pending");
  });

  it("allows the guarded update when the guard accepts the stored record", async () => {
    const adapter = new GuardTestAdapter();
    const stored = new ConditionalRepoItem({ id: "1", status: "pending" } as any);
    adapter.stored = { ...stored };
    const repo = new GuardTestRepository(adapter as any, ConditionalRepoItem, true);
    const candidate = new ConditionalRepoItem({ id: "1", status: "running" } as any);

    const prepared = await repo.prepare(
      candidate,
      ctx((record: any) => record?.status === "pending")
    );
    expect(prepared[0].status).toBe("running");
    expect(adapter.reads).toEqual(["1"]);
  });
});
