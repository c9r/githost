// deviceName (src/lib/device.ts): the name offered for the device a person turns notifications
// on from, checked against the user agents real devices send.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deviceName } from "../src/lib/device.ts";

const UA = {
  // Safari on iOS 18, and the same phone's installed web app (no "Safari/" token).
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iphoneApp:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  // iPadOS asks for desktop pages: a Mac's agent, with touch.
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  // Chrome's reduced agent on Android: no model, "K".
  androidChrome:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  samsung:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36",
  macChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  windowsEdge:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
};

void test("phones and tablets by what they are: iPhone, iPad, Android phone", () => {
  assert.equal(deviceName(UA.iphone, true), "iPhone");
  assert.equal(deviceName(UA.iphoneApp, true), "iPhone");
  assert.equal(deviceName(UA.ipad, true), "iPad");
  assert.equal(deviceName(UA.androidChrome, true), "Android phone");
  assert.equal(deviceName(UA.androidTablet, true), "Android tablet");
});

void test("a browser is named where it tells devices apart: not Android's own Chrome", () => {
  assert.equal(
    deviceName(UA.samsung, true),
    "Android phone · Samsung Internet",
  );
  assert.equal(deviceName(UA.ipad, false), "Mac · Safari");
  assert.equal(deviceName(UA.macChrome, false), "Mac · Chrome");
  assert.equal(deviceName(UA.windowsEdge, false), "Windows · Edge");
});
