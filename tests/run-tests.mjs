import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";

mkdirSync(".tmp-test", { recursive: true });
buildSync({
    entryPoints: ["tests/sync.test.ts"],
    outfile: ".tmp-test/sync.test.cjs",
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    logLevel: "info"
});
const result = spawnSync(process.execPath, [".tmp-test/sync.test.cjs"], { stdio: "inherit" });
process.exit(result.status ?? 1);
