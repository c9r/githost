// A Domain's edge (src/domain/edge.ts): the route tree, errors as responses and back through the
// typed client, the guard and the caller's authority before any route, and the tail after every
// request, refused or not.
import { describe, expect, it } from "vitest";
import { HttpError } from "../src/api/http";
import {
  call,
  type Edge,
  type Fetcher,
  methods,
  next,
  notFound,
  ok,
  parseBody,
  serve,
} from "../src/domain/edge";

interface Who {
  readonly login: string;
}

const parseName = (v: unknown): { name: string } => {
  if (
    typeof v === "object" &&
    v !== null &&
    "name" in v &&
    typeof v.name === "string"
  )
    return { name: v.name };
  throw new HttpError(400, "name is required");
};

/** A small Domain: GET /hello/<name>, POST /echo {name}; created unless `absent`. */
function domain(o: { absent?: boolean } = {}) {
  const log: string[] = [];
  const edge: Edge<Who> = {
    guard: () =>
      o.absent === true
        ? Response.json({ message: "no such thing" }, { status: 404 })
        : undefined,
    access: (req) => {
      const who = req.headers.get("x-test-who");
      if (who === null) throw new HttpError(401, "no credential");
      return { login: who };
    },
    route: (who, r0) => {
      const [s, r] = next(r0);
      switch (s) {
        case "hello": {
          const [name, r2] = next(r);
          if (name === undefined) throw notFound();
          return methods(r2, { GET: () => ok({ hello: name, by: who.login }) });
        }
        case "echo":
          return methods(r, {
            POST: async () => ok(await parseBody(r.request, parseName)),
          });
        default:
          throw notFound();
      }
    },
    tail: () => {
      log.push("tail");
      return Promise.resolve();
    },
  };
  const stub: Fetcher = { fetch: (req) => serve(req, edge) };
  return { stub, log };
}

const asAna = { "x-test-who": "ana" };
const any = (v: unknown): unknown => v;

describe("a Domain's edge", () => {
  it("routes by segment and method, and the client gets the typed answer", async () => {
    const { stub, log } = domain();
    expect(
      await call(
        stub,
        { method: "GET", path: "/hello/b%20o", headers: asAna },
        any,
      ),
    ).toEqual({ hello: "b o", by: "ana" });
    expect(
      await call(
        stub,
        { method: "POST", path: "/echo", body: { name: "x" }, headers: asAna },
        parseName,
      ),
    ).toEqual({ name: "x" });
    expect(log).toEqual(["tail", "tail"]);
  });

  it("turns errors into statuses and back into HttpErrors at the client: 404, 405 with Allow, 400", async () => {
    const { stub } = domain();
    const res = await stub.fetch(
      new Request("https://domain/hello/x", {
        method: "DELETE",
        headers: asAna,
      }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    await expect(
      call(stub, { method: "GET", path: "/nope", headers: asAna }, any),
    ).rejects.toMatchObject({
      status: 404,
    });
    const bad = call(
      stub,
      { method: "POST", path: "/echo", body: { nom: 1 }, headers: asAna },
      any,
    );
    await expect(bad).rejects.toBeInstanceOf(HttpError);
    await expect(bad).rejects.toMatchObject({
      status: 400,
      message: "name is required",
    });
  });

  it("refuses before any route: absent is 404, no credential is 401; the tail runs either way", async () => {
    const absent = domain({ absent: true });
    await expect(
      call(
        absent.stub,
        { method: "GET", path: "/hello/x", headers: asAna },
        any,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const open = domain();
    await expect(
      call(open.stub, { method: "GET", path: "/hello/x" }, any),
    ).rejects.toMatchObject({
      status: 401,
    });
    expect([...absent.log, ...open.log]).toEqual(["tail", "tail"]);
  });

  it("an error that isn't an HttpError is a bare 500", async () => {
    const edge: Edge<null> = {
      access: () => null,
      route: () => {
        throw new Error("secret detail");
      },
      tail: () => Promise.resolve(),
    };
    const res = await serve(new Request("https://domain/x"), edge);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "internal error" });
  });
});
