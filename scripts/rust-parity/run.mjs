import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { withGateway } from "./fixture.mjs";
import { discovery, catalog, widget, widgetModes } from "./catalog.mjs";
import { workspace, bridges, forms, events, resume, identity } from "./scenarios.mjs";

function normalize(report, { origin, home }) {
  // Releases can move ahead of the pinned reference. Every surface must agree within one build.
  const { packageVersion } = report.health;
  assert.match(packageVersion, /^\d+\.\d+\.\d+(?:[-+].+)?$/);

  for (const info of [
    report.initialize.serverInfo,
    report.disabled.serverInfo,
    report.discover.result._meta["io.modelcontextprotocol/serverInfo"],
  ]) {
    assert.equal(info.version, packageVersion, "serverInfo and health disagree on package version");

    delete info.version;
  }
  delete report.health.packageVersion;

  const ids = new Map();
  function visit(value, key) {
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, visit(value[k], k)]),
      );
    if (key === "durationMs") {
      assert.ok(Number.isInteger(value) && value >= 0);

      return 0;
    }
    if (typeof value !== "string") return value;

    return value
      .replaceAll(home, "<home>")
      .replaceAll(origin, "<origin>")
      .replaceAll(report.resources.resources[0].uri, "<widget-uri>")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<timestamp>")
      .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, (id) => {
        if (!ids.has(id)) ids.set(id, `<id-${ids.size}>`);

        return ids.get(id);
      });
  }

  return visit(report);
}

async function exercise(fixture) {
  const report = {};
  const api = await discovery(fixture, report);
  await catalog(fixture, api, report);
  await widget(fixture, api, report);
  await bridges(fixture, api, report);
  await forms(fixture, api, report);
  const workspaceId = await workspace(fixture, api, report);
  console.log("  workspace, review, bridges and shell cancellation passed");
  const threadId = await events(fixture, api, report);
  console.log("  T3 cancellation, replay, outage and independent readers passed");
  if (fixture.issue) {
    await identity(fixture, threadId);
    console.log("  verified fixture issuer and separate grant cursors");
  }
  await resume(fixture, api, report, workspaceId, threadId);
  console.log("  gateway restart, persisted checkpoints and cursors passed");

  await widgetModes(fixture, report);
  console.log("  changes and off widget modes passed");

  return normalize(report, fixture);
}

const [, , root, target] = process.argv;
assert.ok(root && target, "Pass a built reference tree and --baseline-only or a native debug binary");

const binary = target === "--baseline-only" ? undefined : resolve(target);
const reference = resolve(root);
console.log("Testing TypeScript reference");
const baseline = await withGateway(reference, undefined, exercise);
assert.deepEqual(baseline.discover.result.capabilities.events, {});
assert.match(baseline.discover.result.instructions, /t3\.inbox_activity/);

for (const [name, result] of Object.entries(baseline.forms)) {
  assert.deepEqual(result, { validation: true, forwarded: false }, name);
}
console.log(binary ? "Testing native gateway" : "Repeating TypeScript reference with fresh state");
const candidate = await withGateway(reference, binary, exercise);
const differences = [];
function compare(a, b, path) {
  if (isDeepStrictEqual(a, b)) return;

  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) compare(a[key], b[key], path + "." + key);
  } else differences.push(path);
}
compare(baseline, candidate, "gateway");
assert.equal(differences.length, 0, `Differences at ${differences.slice(0, 40).join(", ")}`);

console.log(binary ? "Native parity passed" : "TS reference repeatability passed");
