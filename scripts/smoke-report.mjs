/**
 * The pass/fail line printer `scripts/smoke.mjs` and `scripts/pack-smoke.mjs`
 * share. `report(name, ok, detail)` prints one `ok` / `FAIL` line (the detail,
 * indented, only on failure), counts failures, and returns `ok`.
 */
export function createReporter() {
  const state = { failures: 0 };
  function report(name, ok, detail) {
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`);
    if (!ok) {
      state.failures += 1;
      if (detail) console.log(`      ${String(detail).split('\n').join('\n      ')}`);
    }
    return ok;
  }
  return { report, failures: () => state.failures };
}
