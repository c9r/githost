// pngjs ships no types (and @types/pngjs is not a dependency): the part of its API the UI gate uses.
declare module "pngjs" {
  export interface PNGOptions {
    width?: number;
    height?: number;
  }
  export interface PackOptions {
    colorType?: number;
    deflateLevel?: number;
  }
  export class PNG {
    constructor(options?: PNGOptions);
    width: number;
    height: number;
    data: Buffer;
    static sync: {
      read(buffer: Buffer): PNG;
      write(png: PNG, options?: PackOptions): Buffer;
    };
    static bitblt(
      src: PNG,
      dst: PNG,
      srcX: number,
      srcY: number,
      width: number,
      height: number,
      deltaX: number,
      deltaY: number,
    ): void;
  }
}
