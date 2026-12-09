/// <reference types="vite/client" />

/** A per-build id (vite.config.ts `define`), appended to public/data URLs so a deploy busts their cache. */
declare const __BUILD_ID__: string;
