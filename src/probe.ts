// Probe a real page: navigate + snapshot only. Never submits forms.
// Usage: node src/probe.ts <url>
import { Broker } from "./broker.ts";
import { formatSnapshot } from "./diff.ts";

const url = process.argv[2];
if (!url) { console.error("usage: node src/probe.ts <url>"); process.exit(2); }
const broker = await Broker.open();
try {
  const t0 = performance.now();
  await broker.goto(url);
  await new Promise((r) => setTimeout(r, 2500)); // let SPA settle for probe
  const snap = await broker.snapshot();
  console.log(`loaded in ${(performance.now() - t0).toFixed(0)}ms`);
  console.log(formatSnapshot(snap).slice(0, 4000));
} finally {
  await broker.close();
}
