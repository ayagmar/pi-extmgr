import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * pi loads this package's TypeScript source through jiti. A relative import written as
 * `./module.js` names a file that does not exist, so jiti's resolver throws, catches, and probes
 * the filesystem for `./module.ts` on every import: ~4ms each, ~1.3s of pi's startup across the
 * package's ~460 imports. Written as `./module.ts`, the same imports resolve at once.
 */
const relativeJsSpecifier = /(?:\bfrom|\bimport\()\s*["'](\.{1,2}\/[^"']+\.js)["']/g;

function typeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typeScriptFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

void test("relative imports in src/ name .ts files, not .js (jiti resolves .js -> .ts slowly)", () => {
  const offenders = typeScriptFiles("src").flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(relativeJsSpecifier)].map(
      (match) => `${path}: ${match[1]}`
    )
  );

  assert.deepEqual(offenders, []);
});
