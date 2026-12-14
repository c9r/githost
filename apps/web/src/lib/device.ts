/**
 * A name a person recognizes for the device they're on, offered (editable) when it turns on
 * notifications, and shown in Settings › Notifications' list: "iPhone", "iPad", "Android phone",
 * "Mac · Safari". From the user agent and whether the screen is touch (iPadOS asks for desktop
 * pages, so a Mac with touch is an iPad). An installed web app reports its browser's agent.
 */
export function deviceName(ua: string, touch: boolean): string {
  if (/iPhone|iPod/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (ua.includes("Macintosh") && touch)) return "iPad";
  const browser = /Edg[A]?\//.test(ua)
    ? "Edge"
    : /SamsungBrowser\//.test(ua)
      ? "Samsung Internet"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "";
  if (/Android/.test(ua)) {
    // Chrome is Android's own browser: naming it says nothing; another is worth saying.
    const device = /Mobile/.test(ua) ? "Android phone" : "Android tablet";
    return browser !== "" && browser !== "Chrome"
      ? `${device} · ${browser}`
      : device;
  }
  const device = ua.includes("Macintosh")
    ? "Mac"
    : ua.includes("Windows")
      ? "Windows"
      : ua.includes("CrOS")
        ? "Chromebook"
        : "Linux";
  return browser !== "" ? `${device} · ${browser}` : device;
}
