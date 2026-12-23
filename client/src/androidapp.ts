/**
 * What the NeoChat Android app adds to the page (android/app/src/main/assets/bridge.js); undefined
 * in a browser.
 */
interface AndroidApp {
  changeServer(): void;
}

export const androidApp = (window as Window & { __neoApp?: AndroidApp }).__neoApp;
