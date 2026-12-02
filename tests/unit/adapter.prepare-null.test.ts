import { it } from "@decaf-ts/for-testing";
/* eslint-disable @typescript-eslint/no-unused-vars */
import { Cascade, BaseModel, Context, oneToMany, oneToOne, pk, table } from "@decaf-ts/core";
import { model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { prop, type Constructor } from "@decaf-ts/decoration";
import { CouchDBAdapter } from "../../src/adapter";
import type { MangoQuery } from "../../src/types";

Model.setBuilder(Model.fromModel);

@table("prepare_null_image")
@model()
class PrepareNullImage extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  content!: string;

  constructor(arg?: ModelArg<PrepareNullImage>) {
    super(arg);
  }
}

@table("prepare_null_child")
@model()
class PrepareNullChild extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<PrepareNullChild>) {
    super(arg);
  }
}

@table("prepare_null_parent")
@model()
class PrepareNullParent extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @prop()
  note?: string;

  @oneToOne(
    () => PrepareNullImage,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  single?: PrepareNullImage | string;

  @oneToMany(
    () => PrepareNullChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  children?: (PrepareNullChild | string)[];

  constructor(arg?: ModelArg<PrepareNullParent>) {
    super(arg);
  }
}

class PrepareTestAdapter extends CouchDBAdapter<any, any, Context<any>> {
  constructor() {
    super({}, "prepare-test-couchdb");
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
}

describe("CouchDBAdapter.prepare null handling", () => {
  const adapter = new PrepareTestAdapter();
  const ctx = new Context<any>();

  it("omits scalar relations and regular properties set to null", () => {
    const prepared = adapter.prepare(
      new PrepareNullParent({
        id: "p1",
        name: "parent",
        note: null,
        single: null,
      } as any),
      ctx
    );

    expect(prepared.record).not.toHaveProperty("single");
    expect(prepared.record).not.toHaveProperty("note");
    expect(prepared.record.id).toBe("p1");
    expect(prepared.record.name).toBe("parent");
  });

  it("stores list relations cleared with null as an empty array", () => {
    const prepared = adapter.prepare(
      new PrepareNullParent({
        id: "p2",
        name: "parent",
        children: null,
      } as any),
      ctx
    );

    expect(prepared.record).toHaveProperty("children");
    expect(prepared.record.children).toEqual([]);
  });

  it("keeps defined relations and properties", () => {
    const prepared = adapter.prepare(
      new PrepareNullParent({
        id: "p3",
        name: "parent",
        note: "keep",
        single: "img-1",
        children: ["child-1"],
      } as any),
      ctx
    );

    expect(prepared.record.single).toBe("img-1");
    expect(prepared.record.children).toEqual(["child-1"]);
    expect(prepared.record.note).toBe("keep");
  });
});
