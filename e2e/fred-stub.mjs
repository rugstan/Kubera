// A stand-in for FRED's keyless CSV endpoint (fred.stlouisfed.org/graph/fredgraph.csv)
// for the e2e server, which reads it through FRED_BASE_URL (playwright.config.ts).
// With live figures the rates job (app/api/cron/rates) really refreshes the
// "rates" tag, so e2e/rates-revalidation.spec.ts exercises revalidation whether or
// not the machine can reach FRED.
//
//   node e2e/fred-stub.mjs <port>

import { createServer } from "node:http";

const port = Number(process.argv[2] ?? process.env.E2E_FRED_PORT ?? 4001);

/** The series lib/rates reads, around plausible levels. */
const LEVELS = { DGS5: 4.05, DGS10: 4.33, SOFR30DAYAVG: 3.87, DPRIME: 6.75 };

/** The last ten weekdays before today, so the figures are always recent. */
function csv(id) {
  const rows = [];
  for (let back = 14; back >= 1; back--) {
    const day = new Date(Date.now() - back * 86_400_000);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    rows.push(`${day.toISOString().slice(0, 10)},${(LEVELS[id] + (back % 3) * 0.01).toFixed(2)}`);
  }
  return `observation_date,${id}\n${rows.join("\n")}\n`;
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/") {
    res.end("ok");
    return;
  }
  const id = url.searchParams.get("id") ?? "";
  if (url.pathname !== "/graph/fredgraph.csv" || !Object.hasOwn(LEVELS, id)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.end(csv(id));
}).listen(port, "127.0.0.1", () => console.log(`FRED stub listening on http://127.0.0.1:${port}`));
