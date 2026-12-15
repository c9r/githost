// pngjs ships no types: the part of its API the kit's test reads (tests/ui/pngjs.d.ts is the UI gate's, in its own
// tsconfig).
declare module "pngjs" {
  export class PNG {
    width: number;
    height: number;
    data: Buffer;
    static sync: { read(buffer: Buffer): PNG };
  }
}
