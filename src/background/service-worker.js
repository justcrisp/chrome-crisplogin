/**
 * MV3 service worker 入口。
 *
 * 这里刻意只做一件事：把 chrome 注入给 createApp。
 * 所有逻辑都在 app.js 里，因此可以被 Node 用假 chrome 直接载入测试。
 */
import { createApp } from './app.js';

createApp(globalThis.chrome).start();
