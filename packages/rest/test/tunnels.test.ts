import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { codespaceName, getOwnCodespace } from "../src/codespaces.ts";
import { BOUNDS, tunnelCall, tunnelTokenOf } from "../src/tunnels.ts";
import {
  AGENT,
  CODESPACE_NOW,
  TUNNEL_CONNECT,
  TUNNEL_PORTS,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

const NAME = codespaceName({ id: AGENT, owner: "mona", name: "helper" });
const AUTH = "Tunnel " + TUNNEL_PORTS;

void describe("a codespace's connection", () => {
  void it("carries its tunnel on this origin when gh asks ?internal=true", async () => {
    const { deps, counts } = world(mona);
    const c = await getOwnCodespace(deps, NAME, CODESPACE_NOW, true);
    assert.deepEqual(c.connection, {
      tunnelProperties: {
        connectAccessToken: TUNNEL_CONNECT,
        managePortsAccessToken: TUNNEL_PORTS,
        serviceUri: "https://githost.test/",
        tunnelId: NAME,
        clusterId: "githost",
        domain: "githost.test",
      },
    });
    assert.ok(total(counts) <= 4);
    const plain = await getOwnCodespace(world(mona).deps, NAME, CODESPACE_NOW);
    assert.equal("connection" in plain, false);
  });
});

void describe("the Dev Tunnels management API", () => {
  void it("reads `Authorization: Tunnel <token>` and nothing else", () => {
    assert.equal(tunnelTokenOf("Tunnel abc"), "abc");
    assert.equal(tunnelTokenOf("Bearer abc"), undefined);
    assert.equal(tunnelTokenOf(null), undefined);
  });

  void it("answers the tunnel with its relay, on its ports token alone, within its bound", async () => {
    // Whoever calls: the token is the credential.
    const { deps, counts } = world(stranger);
    const t = await tunnelCall(deps, "GET", [NAME], AUTH, undefined);
    assert.equal(t.status, 200);
    assert.deepEqual(t.body, {
      tunnelId: NAME,
      clusterId: "githost",
      domain: "githost.test",
      name: NAME,
      endpoints: [
        {
          hostId: String(AGENT),
          connectionMode: "TunnelRelay",
          clientRelayUri:
            "wss://githost.test/-/machine/tunnel?agent=mona%2Fhelper",
        },
      ],
      ports: [],
    });
    assert.ok(total(counts) <= BOUNDS.tunnelCall);
  });

  void it("refuses another token, no token, and a name whose words aren't its agent's", async () => {
    const { deps } = world(stranger);
    await assert.rejects(
      tunnelCall(deps, "GET", [NAME], "Tunnel " + TUNNEL_CONNECT, undefined),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      tunnelCall(deps, "GET", [NAME], "Bearer " + TUNNEL_PORTS, undefined),
      (e) => status(e) === 401,
    );
    const other = codespaceName({ id: AGENT, owner: "mona", name: "other" });
    await assert.rejects(
      tunnelCall(deps, "GET", [other], AUTH, undefined),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      tunnelCall(deps, "DELETE", [NAME], AUTH, undefined),
      (e) => status(e) === 405,
    );
  });

  void it("keeps no ports: a read finds none, a create echoes, a delete is done", async () => {
    const { deps } = world(stranger);
    const call = (method: string, path: string[], body?: unknown) =>
      tunnelCall(deps, method, [NAME, ...path], AUTH, body);
    assert.deepEqual((await call("GET", ["ports"])).body, { value: [] });
    await assert.rejects(
      call("GET", ["ports", "8080"]),
      (e) => status(e) === 404,
    );
    assert.deepEqual(
      (await call("PUT", ["ports", "8080"], { protocol: "auto" })).body,
      {
        protocol: "auto",
        portNumber: 8080,
        tunnelId: NAME,
        clusterId: "githost",
      },
    );
    assert.deepEqual((await call("POST", ["ports"], { portNumber: 22 })).body, {
      portNumber: 22,
      tunnelId: NAME,
      clusterId: "githost",
    });
    assert.equal((await call("DELETE", ["ports", "8080"])).status, 200);
    await assert.rejects(call("PUT", ["ports", "0"]), (e) => status(e) === 404);
  });
});
