// The Workers runtime's globals, the one copy every githost Worker and lib itself compile with: the
// values workerd puts on globalThis (fetch, Response, URL, crypto, console, timers, streams and the
// rest of the web platform it implements), each with its instance type, and the fetch family's
// init types (RequestInit, BodyInit and the like) that go with them, all taken from
// @cloudflare/workers-types' module exports. It is the one ambient declaration, and it has to be:
// these are globals at runtime and no module exports them, so code can only reach them as globals,
// and the DOM lib's types for them are wrong for Workers. Everything else Workers-specific
// (SqlStorage, DurableObjectState, Queue, ExecutionContext and the like) is a type, and each file
// imports what it uses from @cloudflare/workers-types (the owner, 2026-12-14: no ambient types).
//
// A Worker adopts it with `"types": ["@githost/lib/runtime"]` in its tsconfig (and @githost/lib as
// a workspace dependency), in place of including apps/gateway's copy. test/workerd/globals.test.ts
// holds it to the globals workerd has at the Workers' compatibility date.
import * as Workers from "@cloudflare/workers-types";

declare global {
  var AbortController: typeof Workers.AbortController;
  type AbortController = Workers.AbortController;
  var AbortSignal: typeof Workers.AbortSignal;
  type AbortSignal = Workers.AbortSignal;
  var Blob: typeof Workers.Blob;
  type Blob = Workers.Blob;
  var ByteLengthQueuingStrategy: typeof Workers.ByteLengthQueuingStrategy;
  type ByteLengthQueuingStrategy = Workers.ByteLengthQueuingStrategy;
  var Cache: typeof Workers.Cache;
  type Cache = Workers.Cache;
  var CacheStorage: typeof Workers.CacheStorage;
  type CacheStorage = Workers.CacheStorage;
  var CompressionStream: typeof Workers.CompressionStream;
  type CompressionStream = Workers.CompressionStream;
  var CountQueuingStrategy: typeof Workers.CountQueuingStrategy;
  type CountQueuingStrategy = Workers.CountQueuingStrategy;
  var Crypto: typeof Workers.Crypto;
  type Crypto = Workers.Crypto;
  var CryptoKey: typeof Workers.CryptoKey;
  type CryptoKey = Workers.CryptoKey;
  var DOMException: typeof Workers.DOMException;
  type DOMException = Workers.DOMException;
  var DecompressionStream: typeof Workers.DecompressionStream;
  type DecompressionStream = Workers.DecompressionStream;
  var Event: typeof Workers.Event;
  type Event = Workers.Event;
  var EventSource: typeof Workers.EventSource;
  type EventSource = Workers.EventSource;
  var EventTarget: typeof Workers.EventTarget;
  type EventTarget<
    EventMap extends Record<string, Event> = Record<string, Event>,
  > = Workers.EventTarget<EventMap>;
  var File: typeof Workers.File;
  type File = Workers.File;
  var FixedLengthStream: typeof Workers.FixedLengthStream;
  type FixedLengthStream = Workers.FixedLengthStream;
  var FormData: typeof Workers.FormData;
  type FormData = Workers.FormData;
  var HTMLRewriter: typeof Workers.HTMLRewriter;
  type HTMLRewriter = Workers.HTMLRewriter;
  var Headers: typeof Workers.Headers;
  type Headers = Workers.Headers;
  var IdentityTransformStream: typeof Workers.IdentityTransformStream;
  type IdentityTransformStream = Workers.IdentityTransformStream;
  var MessageChannel: typeof Workers.MessageChannel;
  type MessageChannel = Workers.MessageChannel;
  var ReadableStream: typeof Workers.ReadableStream;
  type ReadableStream<R = unknown> = Workers.ReadableStream<R>;
  var ReadableStreamBYOBReader: typeof Workers.ReadableStreamBYOBReader;
  type ReadableStreamBYOBReader = Workers.ReadableStreamBYOBReader;
  var ReadableStreamDefaultReader: typeof Workers.ReadableStreamDefaultReader;
  type ReadableStreamDefaultReader<R = unknown> =
    Workers.ReadableStreamDefaultReader<R>;
  var Request: typeof Workers.Request;
  type Request<
    CfHostMetadata = unknown,
    Cf = Workers.CfProperties<CfHostMetadata>,
  > = Workers.Request<CfHostMetadata, Cf>;
  var Response: typeof Workers.Response;
  type Response = Workers.Response;
  var SubtleCrypto: typeof Workers.SubtleCrypto;
  type SubtleCrypto = Workers.SubtleCrypto;
  var TextDecoder: typeof Workers.TextDecoder;
  type TextDecoder = Workers.TextDecoder;
  var TextDecoderStream: typeof Workers.TextDecoderStream;
  type TextDecoderStream = Workers.TextDecoderStream;
  var TextEncoder: typeof Workers.TextEncoder;
  type TextEncoder = Workers.TextEncoder;
  var TextEncoderStream: typeof Workers.TextEncoderStream;
  type TextEncoderStream = Workers.TextEncoderStream;
  var TransformStream: typeof Workers.TransformStream;
  type TransformStream = Workers.TransformStream;
  var URL: typeof Workers.URL;
  type URL = Workers.URL;
  var URLPattern: typeof Workers.URLPattern;
  type URLPattern = Workers.URLPattern;
  var URLSearchParams: typeof Workers.URLSearchParams;
  type URLSearchParams = Workers.URLSearchParams;
  // Values (WebAssembly.Instance) and types (WebAssembly.Module) under one name: an alias of the namespace.
  export import WebAssembly = Workers.WebAssembly;
  var WebSocket: typeof Workers.WebSocket;
  type WebSocket = Workers.WebSocket;
  var WebSocketPair: typeof Workers.WebSocketPair;
  var WebSocketRequestResponsePair: typeof Workers.WebSocketRequestResponsePair;
  var WritableStream: typeof Workers.WritableStream;
  type WritableStream = Workers.WritableStream;
  var WritableStreamDefaultWriter: typeof Workers.WritableStreamDefaultWriter;
  type WritableStreamDefaultWriter<W = unknown> =
    Workers.WritableStreamDefaultWriter<W>;
  var atob: typeof Workers.atob;
  var btoa: typeof Workers.btoa;
  var caches: typeof Workers.caches;
  var clearInterval: typeof Workers.clearInterval;
  var clearTimeout: typeof Workers.clearTimeout;
  var console: typeof Workers.console;
  var crypto: typeof Workers.crypto;
  var fetch: typeof Workers.fetch;
  var navigator: typeof Workers.navigator;
  var performance: typeof Workers.performance;
  var queueMicrotask: typeof Workers.queueMicrotask;
  var reportError: typeof Workers.reportError;
  var scheduler: typeof Workers.scheduler;
  var setInterval: typeof Workers.setInterval;
  var setTimeout: typeof Workers.setTimeout;
  var structuredClone: typeof Workers.structuredClone;
  // The fetch family's own types, which go with the globals above: fetch(input: RequestInfo,
  // init?: RequestInit), new Response(body: BodyInit, init: ResponseInit).
  type RequestInit<Cf = Workers.CfProperties> = Workers.RequestInit<Cf>;
  type RequestInfo<
    CfHostMetadata = unknown,
    Cf = Workers.CfProperties<CfHostMetadata>,
  > = Workers.RequestInfo<CfHostMetadata, Cf>;
  type HeadersInit = Workers.HeadersInit;
  type BodyInit = Workers.BodyInit;
  type ResponseInit = Workers.ResponseInit;
}
