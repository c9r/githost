// A streamed ZIP of stored (uncompressed) files, for a run's log archive. Bytes pass through
// once; memory stays constant. Sizes come from R2 up front; CRC-32 is computed as bytes pass
// and written in each entry's data descriptor (flag bit 3) and the central directory. No
// ZIP64: an archive is at most LOG_ZIP_JOBS logs of at most 64 MiB each.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++)
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(crc: number, b: Uint8Array): number {
  let c = ~crc >>> 0;
  for (const x of b) {
    const t = CRC_TABLE[(c ^ x) & 0xff];
    if (t === undefined) throw new Error("crc32: table index out of range");
    c = t ^ (c >>> 8);
  }
  return ~c >>> 0;
}

export interface ZipEntry {
  name: string;
  size: number;
  body: ReadableStream<Uint8Array> | null; // null: an empty file
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time:
      (d.getUTCHours() << 11) |
      (d.getUTCMinutes() << 5) |
      (d.getUTCSeconds() >> 1),
    date:
      ((d.getUTCFullYear() - 1980) << 9) |
      ((d.getUTCMonth() + 1) << 5) |
      d.getUTCDate(),
  };
}

export function zipStream(
  entries: ZipEntry[],
  at = new Date(),
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const { time, date } = dosTime(at);
  const FLAGS = 0x0808; // data descriptor, UTF-8 names
  return new ReadableStream<Uint8Array>({
    async start(ctl) {
      let offset = 0;
      const central: Uint8Array[] = [];
      const put = (b: Uint8Array) => {
        ctl.enqueue(b);
        offset += b.length;
      };
      for (const e of entries) {
        const name = enc.encode(e.name);
        const start = offset;
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true);
        h.setUint16(4, 20, true);
        h.setUint16(6, FLAGS, true);
        h.setUint16(8, 0, true);
        h.setUint16(10, time, true);
        h.setUint16(12, date, true);
        h.setUint32(18, e.size, true);
        h.setUint32(22, e.size, true);
        h.setUint16(26, name.length, true);
        put(new Uint8Array(h.buffer));
        put(name);
        let crc = 0;
        let n = 0;
        if (e.body !== null) {
          const r = e.body.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            crc = crc32(crc, value);
            n += value.length;
            put(value);
          }
        }
        if (n !== e.size)
          throw new Error(`zip: ${e.name}: ${n} bytes, expected ${e.size}`);
        const dd = new DataView(new ArrayBuffer(16));
        dd.setUint32(0, 0x08074b50, true);
        dd.setUint32(4, crc, true);
        dd.setUint32(8, n, true);
        dd.setUint32(12, n, true);
        put(new Uint8Array(dd.buffer));
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true);
        c.setUint16(4, 20, true);
        c.setUint16(6, 20, true);
        c.setUint16(8, FLAGS, true);
        c.setUint16(10, 0, true);
        c.setUint16(12, time, true);
        c.setUint16(14, date, true);
        c.setUint32(16, crc, true);
        c.setUint32(20, n, true);
        c.setUint32(24, n, true);
        c.setUint16(28, name.length, true);
        c.setUint32(42, start, true);
        central.push(new Uint8Array(c.buffer), name);
      }
      const cdStart = offset;
      for (const b of central) put(b);
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, entries.length, true);
      end.setUint16(10, entries.length, true);
      end.setUint32(12, offset - cdStart, true);
      end.setUint32(16, cdStart, true);
      put(new Uint8Array(end.buffer));
      ctl.close();
    },
  });
}
