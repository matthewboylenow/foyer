/**
 * Reload the player page the way the kiosk loaded it. An enrolled device
 * loads /display/<id>/k/<key> and the page strips the key from the
 * address bar; a plain location.reload() would then come back without the
 * key and the device would beat anonymously until Chromium restarted. The
 * keyed page records its original address here; every reload path in the
 * player uses it.
 */
const KEY = 'foyer:kioskUrl';

export function rememberKioskUrl(href: string): void {
  try {
    sessionStorage.setItem(KEY, href);
  } catch {
    /* no sessionStorage: reloads fall back to the current address */
  }
}

/** The address the kiosk loaded (keyed when enrolled), else the current one. */
export function kioskUrl(): string {
  try {
    return sessionStorage.getItem(KEY) ?? window.location.href;
  } catch {
    return window.location.href;
  }
}

export function reloadPlayer(): void {
  let target: string | null = null;
  try {
    target = sessionStorage.getItem(KEY);
  } catch {
    target = null;
  }
  if (target && target !== window.location.href) window.location.replace(target);
  else window.location.reload();
}
