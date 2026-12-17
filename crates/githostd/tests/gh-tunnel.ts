// Try `gh codespace ssh` and `cp`, unmodified, against githostd's machine door on this machine. This
// is a stand-in for githost's side: the codespace REST, the Dev Tunnels management API, and a relay
// that passes gh's WebSocket to the door, adding the door's key (as githost's engine does).
//
//   KEY=k cargo run -p githostd --example machine_door &   # the door on 127.0.0.1:7703
//   KEY=k node crates/githostd/tests/gh-tunnel.ts &               # this, on 7790 (relay on 7791)
//   export GITHUB_API_URL=http://127.0.0.1:7790 GITHUB_SERVER_URL=http://127.0.0.1:7790 \
//     GH_TOKEN=x HTTP_PROXY=http://127.0.0.1:7790 NO_PROXY=127.0.0.1
//   gh codespace ssh -c agent-machine -- 'echo "$TRY_SECRET"'
//   gh codespace cp -e -c agent-machine some.file remote:/tmp/some.file
//
// gh puts the management API on `cp.<domain>` (it skips the cluster prefix for that), and HTTP_PROXY
// sends that name here without a hosts entry. The machine needs OpenSSH's sshd at /usr/sbin/sshd, an
// unlocked account, and the agent image's /etc/bash.bashrc line (crates/githostd/ssh-env.sh) for the
// environment to reach `ssh host cmd`.
import http from "node:http";
import net from "node:net";

const port = Number(process.env.FAKE_PORT ?? 7790);
const relayPort = port + 1;
const doorPort = Number(process.env.DOOR_PORT ?? 7703);
const key = process.env.KEY ?? "k3y";
const host = process.env.CP_HOST ?? "cp.localtest";

const codespace = {
  name: "agent-machine",
  display_name: "agent",
  state: "Available",
  owner: { login: "me" },
  billable_owner: { login: "me" },
  repository: { full_name: "githost/githost" },
  connection: {
    tunnelProperties: {
      connectAccessToken: "connect-token",
      managePortsAccessToken: "manage-token",
      serviceUri: `http://${host}:${port}/`,
      tunnelId: "t1",
      clusterId: "local",
      domain: host,
    },
  },
  runtime_constraints: { allowed_port_privacy_settings: ["private"] },
  pending_operation: false,
};
const ports = new Map<number, unknown>();

http
  .createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    console.log(req.method, u.pathname, u.search);
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    let m: RegExpMatchArray | null;
    if (u.pathname === `/user/codespaces/${codespace.name}`)
      return json(200, codespace);
    if (u.pathname === "/user/codespaces")
      return json(200, { total_count: 1, codespaces: [codespace] });
    if (u.pathname === "/user") return json(200, { login: "me" });
    if (u.pathname === "/tunnels/t1")
      return json(200, {
        tunnelId: "t1",
        clusterId: "local",
        domain: host,
        endpoints: [
          {
            hostId: "h1",
            connectionMode: "TunnelRelay",
            clientRelayUri: `ws://127.0.0.1:${relayPort}/relay`,
          },
        ],
        ports: [...ports.values()],
      });
    if (u.pathname === "/tunnels/t1/ports")
      return json(200, { value: [...ports.values()] });
    if ((m = u.pathname.match(/^\/tunnels\/t1\/ports\/(\d+)$/)) !== null) {
      const n = Number(m[1]);
      if (req.method === "GET")
        return ports.has(n)
          ? json(200, ports.get(n))
          : json(404, { title: "no" });
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const sent = JSON.parse(body === "" ? "{}" : body) as Record<
          string,
          unknown
        >;
        const p = {
          ...sent,
          portNumber: n,
          tunnelId: "t1",
          clusterId: "local",
        };
        ports.set(n, p);
        json(200, p);
      });
      return;
    }
    json(404, { message: "Not Found" });
  })
  .listen(port, "127.0.0.1");

// The relay: gh's upgrade request goes to the door with the door's key added after its first line.
net
  .createServer((c) => {
    let head = Buffer.alloc(0);
    const onData = (b: Buffer) => {
      head = Buffer.concat([head, b]);
      const i = head.indexOf("\r\n");
      if (i < 0) return;
      c.off("data", onData);
      const first = head.subarray(0, i).toString().replace("/relay", "/tunnel");
      console.log("relay", first);
      const d = net.connect(doorPort, "127.0.0.1", () => {
        d.write(`${first}\r\nx-githost-door: ${key}\r\n`);
        d.write(head.subarray(i + 2));
        c.pipe(d);
        d.pipe(c);
      });
      d.on("error", () => c.destroy());
      c.on("error", () => d.destroy());
      d.on("close", () => c.destroy());
      c.on("close", () => d.destroy());
    };
    c.on("data", onData);
  })
  .listen(relayPort, "127.0.0.1");
console.log(
  `fake githost on ${port}, relay on ${relayPort}, door on ${doorPort}`,
);
