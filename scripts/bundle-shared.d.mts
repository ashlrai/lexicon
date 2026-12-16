import type { Plugin } from 'esbuild';

export const banner: string;
export const sideEffectFreeSrc: Plugin;
export const builtinsViaRequire: Plugin;
export const lazyAjvProvider: Plugin;
