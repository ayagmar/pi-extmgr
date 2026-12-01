import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getPackageCatalog } from "../src/packages/catalog.ts";
import { comparePackageScopes, movePackageBetweenScopes } from "../src/packages/scopes.ts";

/**
 * A settings.json `npmCommand` that stands in for npm. `npm view` prints the version in
 * latest.txt; `npm install` fails with the text in fail.txt when it exists, otherwise writes
 * each package at that version under --prefix.
 */
const FAKE_NPM = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const here = dirname(new URL(import.meta.url).pathname);
const latest = readFileSync(join(here, "latest.txt"), "utf8").trim();
const args = process.argv.slice(2);
if (args[0] === "view") {
  process.stdout.write(JSON.stringify(latest));
} else if (args[0] === "install") {
  const failure = join(here, "fail.txt");
  if (existsSync(failure)) {
    process.stderr.write(readFileSync(failure, "utf8"));
    process.exit(1);
  }
  const prefix = args[args.indexOf("--prefix") + 1];
  for (const spec of args.slice(1, args.indexOf("--prefix"))) {
    const name = spec.replace(/@[^@/]*$/, "");
    const dir = join(prefix, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: latest }));
  }
}
`;

async function withFakeNpm(
  run: (env: {
    cwd: string;
    setLatest: (version: string) => Promise<void>;
    failWith: (text: string) => Promise<void>;
  }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-fake-npm-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const bin = join(root, "bin");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "npm.mjs"), FAKE_NPM, "utf8");
    await writeFile(join(bin, "latest.txt"), "1.0.0", "utf8");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: ["npm:demo-pkg"],
        npmCommand: [process.execPath, join(bin, "npm.mjs")],
      }),
      "utf8"
    );
    await run({
      cwd,
      setLatest: (version) => writeFile(join(bin, "latest.txt"), version, "utf8"),
      failWith: (text) => writeFile(join(bin, "fail.txt"), text, "utf8"),
    });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
}

void test("package catalog keeps npm's error text when output is kept out of the TUI", async () => {
  await withFakeNpm(async ({ cwd, failWith }) => {
    await failWith("npm ERR! 404 Not Found - typo-pkg");
    const catalog = getPackageCatalog(cwd, false, { suppressOutput: true });
    await assert.rejects(catalog.install("npm:typo-pkg", "global"), /npm ERR! 404 Not Found/);
  });
});

void test("package catalog update reports whether pi's update changed an install", async () => {
  await withFakeNpm(async ({ cwd, setLatest }) => {
    const catalog = getPackageCatalog(cwd, false, { suppressOutput: true });

    // The install is missing; pi's update() reinstalls it.
    assert.equal(await catalog.update("npm:demo-pkg"), true);
    // Nothing newer on the registry.
    assert.equal(await catalog.update("npm:demo-pkg"), false);
    // A newer version gets installed.
    await setLatest("1.1.0");
    assert.equal(await catalog.update(), true);
  });
});

void test("comparePackageScopes identifies project overrides and scope-only packages", () => {
  const result = comparePackageScopes([
    { source: "npm:demo@1.0.0", name: "demo", scope: "global" },
    { source: "npm:demo@1.0.0", name: "demo", scope: "project" },
    { source: "npm:global-only", name: "global-only", scope: "global" },
  ]);

  assert.deepEqual(
    result.map(({ name, status }) => ({ name, status })),
    [
      { name: "demo", status: "overridden" },
      { name: "global-only", status: "global-only" },
    ]
  );
});

void test("movePackageBetweenScopes preserves filters, unknown fields, and effective state", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-scopes-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          {
            source: "npm:demo@1.2.3",
            extensions: ["extensions/*.ts", "!extensions/legacy.ts"],
            unknownPackageField: { keep: true },
          },
        ],
        unrelated: { keep: true },
      }),
      "utf8"
    );

    const result = await movePackageBetweenScopes("npm:demo@1.2.3", "global", "project", cwd, true);
    assert.equal(result.moved, true);

    const globalSettings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
      packages?: unknown[];
      unrelated?: unknown;
    };
    const projectSettings = JSON.parse(
      await readFile(join(cwd, ".pi", "settings.json"), "utf8")
    ) as { packages?: Array<Record<string, unknown>> };
    assert.deepEqual(globalSettings.packages, []);
    assert.deepEqual(globalSettings.unrelated, { keep: true });
    assert.deepEqual(projectSettings.packages?.[0], {
      source: "npm:demo@1.2.3",
      extensions: ["extensions/*.ts", "!extensions/legacy.ts"],
      unknownPackageField: { keep: true },
    });
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

void test("movePackageBetweenScopes refuses a conflicting destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-scopes-conflict-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["npm:demo@1.0.0"] }),
      "utf8"
    );
    await writeFile(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ packages: ["npm:demo@2.0.0"] }),
      "utf8"
    );
    const result = await movePackageBetweenScopes("npm:demo@1.0.0", "global", "project", cwd, true);
    assert.equal(result.moved, false);
    assert.match(result.conflict ?? "", /different package configuration/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

void test("package mutations refuse malformed settings without reporting success", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-scopes-malformed-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "settings.json"), "{ invalid", "utf8");

    await assert.rejects(
      () => getPackageCatalog(cwd).install("npm:demo", "global"),
      /Package installation refused/
    );
    const moved = await movePackageBetweenScopes("npm:demo", "global", "project", cwd, true);
    assert.equal(moved.moved, false);
    assert.match(moved.conflict ?? "", /Package scope move refused/);
    assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), "{ invalid");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

void test("package catalog lists project packages first with pi's installed paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-catalog-list-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(cwd, ".pi", "local-pkg"), { recursive: true });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["npm:demo"] }),
      "utf8"
    );
    await writeFile(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ packages: [{ source: "npm:demo", extensions: [] }, "./local-pkg"] }),
      "utf8"
    );

    const catalog = getPackageCatalog(cwd, true);
    const all = await catalog.listInstalledPackages({ dedupe: false });
    assert.deepEqual(
      all.map((pkg) => `${pkg.scope}:${pkg.source}`),
      ["project:npm:demo", "project:./local-pkg", "global:npm:demo"]
    );
    assert.equal(
      all.find((pkg) => pkg.source === "./local-pkg")?.resolvedPath,
      join(cwd, ".pi", "local-pkg")
    );

    const effective = await catalog.listInstalledPackages();
    assert.deepEqual(
      effective.map((pkg) => `${pkg.scope}:${pkg.source}`),
      ["project:npm:demo", "project:./local-pkg"]
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

void test("package catalog install and remove persist the settings entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-extmgr-catalog-persist-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const localPackage = join(root, "local-package");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(localPackage, { recursive: true });
    await writeFile(join(localPackage, "index.ts"), "export default () => {};\n", "utf8");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["npm:keep"], quietStartup: true }),
      "utf8"
    );
    const readSettings = async () =>
      JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
        packages?: unknown[];
        quietStartup?: boolean;
      };

    await getPackageCatalog(cwd).install(localPackage, "global");
    // pi stores local sources relative to the settings directory.
    assert.deepEqual((await readSettings()).packages, ["npm:keep", "../local-package"]);

    await getPackageCatalog(cwd).remove(localPackage, "global");
    const settings = await readSettings();
    assert.deepEqual(settings.packages, ["npm:keep"]);
    assert.equal(settings.quietStartup, true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
