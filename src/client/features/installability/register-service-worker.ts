/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

interface InstallabilityBrowser {
  privateTokenEntry?: boolean;
  readyState: DocumentReadyState;
  addLoadListener(listener: () => void): void;
  serviceWorker?: Pick<ServiceWorkerContainer, 'register'>;
}

function currentBrowser(): InstallabilityBrowser {
  return {
    privateTokenEntry:
      new URL(window.location.href).searchParams.get('private-token-entry') === '1',
    readyState: document.readyState,
    addLoadListener: (listener) => window.addEventListener('load', listener, { once: true }),
    serviceWorker: navigator.serviceWorker,
  };
}

export function registerInstallabilityWorker(
  browser: InstallabilityBrowser = currentBrowser(),
): void {
  // An explicit session opt-in only skips registration. It never removes an
  // existing worker or authorizes input; the account form independently refuses
  // every existing registration/controller before revealing or sending tokens.
  if (browser.privateTokenEntry) return;
  if (!browser.serviceWorker) return;

  const register = (): void => {
    void browser.serviceWorker
      ?.register('/service-worker.js', { scope: '/' })
      .catch(() => undefined);
  };

  if (browser.readyState === 'complete') {
    register();
    return;
  }

  browser.addLoadListener(register);
}
