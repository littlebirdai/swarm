import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const workflow = Bun.YAML.parse(
  read(".github/workflows/nightly-sync-sweep.yml"),
) as { on: Record<string, any>; jobs: Record<string, any> };
const job = workflow.jobs.sweep;
const steps: any[] = job.steps;
const sweepStep = steps.find((step) => /\bbun run sim\b/.test(step.run ?? ""));

describe("nightly sync sweep workflow", () => {
  test("runs every night and on demand", () => {
    expect(workflow.on.schedule).toEqual([
      { cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) },
    ]);
    expect(workflow.on.workflow_dispatch.inputs.seeds).toMatchObject({
      type: "number",
      default: 25,
    });
  });

  test("sets bun up through the shared action before the sweep", () => {
    const setup = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-bun",
    );
    expect(setup).toBeGreaterThan(-1);
    expect(setup).toBeLessThan(steps.indexOf(sweepStep));
    expect(steps.some((step) => step.with?.["bun-version"])).toBe(false);
  });

  test("runs the web sim sweep and fails the job on any non-zero exit", () => {
    expect(sweepStep["working-directory"]).toBe("apps/web");
    expect(sweepStep.run).toBe('bun run sim --sweep "$SWEEP_SEEDS"');
    expect(sweepStep.env.SWEEP_SEEDS).toBe("${{ inputs.seeds || 25 }}");
    for (const holder of [job, ...steps])
      expect(holder["continue-on-error"]).toBeUndefined();
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  test("keeps the failing runs' artifacts", () => {
    const upload = steps.find((step) =>
      String(step.uses).startsWith("actions/upload-artifact@"),
    );
    expect(upload.if).toBe("failure()");
    expect(upload.with.path).toBe(sweepStep.env.SIM_OUT);
  });

  test("the command it runs exists", () => {
    expect(JSON.parse(read("apps/web/package.json")).scripts.sim).toBe(
      "bun scripts/sim.ts",
    );
    expect(read("apps/web/scripts/sim.ts")).toContain('"--sweep": "SIM_SWEEP"');
  });
});
