/**
 * MV3 service worker entry point.
 *
 * It deliberately does one thing only: inject chrome into createApp. All logic
 * lives in app.js, so Node can load it with a fake chrome and test it directly.
 */
import { createApp } from './app.js';

createApp(globalThis.chrome).start();
