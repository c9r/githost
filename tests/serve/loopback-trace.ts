// Preloaded (NODE_OPTIONS=--import) into every Node process of the serve tests/serve starts: each
// request Miniflare's loopback server receives from workerd (it carries the loopback secret) is
// appended to the file GITHOST_LOOPBACK_TRACE names, as `<pid> <method> <path> <what>`, where
// <what> is the ProxyController message's type when there is one. A serve makes none per request
// (scripts/workers.ts): each is a loopback connection from workerd to Node, and a busy serve that
// made one per request or per console line ran the machine out of ports.
import { appendFileSync } from "node:fs";
import http from "node:http";

const out = process.env.GITHOST_LOOPBACK_TRACE;
if (out !== undefined && out !== "") {
  const { emit } = http.Server.prototype as {
    emit: (...a: unknown[]) => boolean;
  };
  http.Server.prototype.emit = function (
    this: http.Server,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    const req = args[0];
    if (
      event === "request" &&
      req instanceof http.IncomingMessage &&
      req.headers["mf-loopback-secret"] !== undefined
    ) {
      const service = req.headers["mf-custom-fetch-service"];
      const line = `${process.pid} ${req.method ?? "?"} ${(req.url ?? "").split("?")[0]}`;
      if (typeof service === "string" && service.includes("PROXY_CONTROLLER")) {
        // The message's type is the start of its JSON body; read a copy, leave the stream as is.
        let head = "";
        req.on("data", (d: Buffer) => {
          if (head.length < 64) head += d.toString("utf8", 0, 64);
        });
        req.on("end", () =>
          appendFileSync(
            out,
            `${line} ${/"type":"([^"]+)"/.exec(head)?.[1] ?? "?"}\n`,
          ),
        );
      } else appendFileSync(out, `${line} -\n`);
    }
    return Reflect.apply<http.Server, unknown[], boolean>(emit, this, [
      event,
      ...args,
    ]);
  };
}
