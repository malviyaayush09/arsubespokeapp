/* Put ONE order back, from a backup, without disturbing anything else.
 *
 *   npm run db:restore-order                      -- lists what can be restored
 *   npm run db:restore-order -- --order 1104      -- shows what it would do
 *   npm run db:restore-order -- --order 1104 --yes
 *
 * For the case this was written for: an order deleted by mistake, with a
 * day's work entered since. Restoring the whole backup would put the order
 * back and throw away everything that happened after it, which is a worse
 * mistake than the one being fixed. So this copies a single order - its
 * garments, their frozen measurements, the payments, the charges and the
 * status history - out of a backup and into the live database.
 *
 * Fresh ids throughout, because the old ones may belong to something else by
 * now. The ORDER NUMBER is kept, because that is what the client's paper
 * says, and the restore refuses if that number is already in use.
 *
 *   --from <path>   a particular backup. Default: the newest that has it.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { resolveDbPath } from "./db-path";

type Args = { order?: string; from?: string; as?: string; yes: boolean };

function parseArgs(argv: string[]): Args {
  const out: Args = { yes: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--yes") out.yes = true;
    else if (argv[i] === "--order") out.order = argv[++i];
    else if (argv[i] === "--from") out.from = argv[++i];
    else if (argv[i] === "--as") out.as = argv[++i];
  }
  return out;
}

function backupsDirFor(dbPath: string) {
  return (
    process.env.ARSU_BACKUP_DIR ??
    path.join(path.dirname(dbPath), "..", "backups")
  );
}

/** Newest first, so "the most recent copy that still had it" is the default. */
function backupFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".db"))
    .map((f) => path.join(dir, f))
    .sort(
      (a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs,
    );
}

type OrderRow = Record<string, unknown> & { id: number; order_no: string };

function ordersIn(file: string): OrderRow[] {
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT o.*, c.name AS client_name, c.phone AS client_phone,
                (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS items
           FROM orders o JOIN clients c ON c.id = o.client_id
          ORDER BY o.order_date DESC`,
      )
      .all() as OrderRow[];
    db.close();
    return rows;
  } catch {
    return [];
  }
}

/** Column names a table actually has, so an older backup still copies. */
function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
    .map((c) => c.name);
}

/** Copy a row's shared columns, dropping id and overriding what is given. */
function copyRow(
  row: Record<string, unknown>,
  liveCols: string[],
  overrides: Record<string, unknown>,
) {
  const out: Record<string, unknown> = {};
  for (const col of liveCols) {
    if (col === "id") continue;
    if (col in overrides) out[col] = overrides[col];
    else if (col in row) out[col] = row[col];
  }
  return out;
}

function insert(
  db: Database.Database,
  table: string,
  values: Record<string, unknown>,
): number {
  const cols = Object.keys(values);
  const stmt = db.prepare(
    `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(", ")})
     VALUES (${cols.map(() => "?").join(", ")})`,
  );
  return Number(stmt.run(...cols.map((c) => values[c])).lastInsertRowid);
}

/** One past the highest plain number in use, for suggesting a free one. */
function nextFreeNumber(db: Database.Database): number {
  const rows = db.prepare("SELECT order_no FROM orders").all() as {
    order_no: string;
  }[];
  let highest = 0;
  for (const r of rows) {
    if (!/^\d+$/.test(r.order_no.trim())) continue;
    const n = Number(r.order_no.trim());
    if (n > highest) highest = n;
  }
  return highest + 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = resolveDbPath();
  const dir = backupsDirFor(dbPath);

  const live = new Database(dbPath, { fileMustExist: true });
  live.pragma("foreign_keys = ON");

  const liveNumbers = new Set(
    (live.prepare("SELECT order_no FROM orders").all() as { order_no: string }[])
      .map((r) => r.order_no),
  );

  const files = args.from ? [path.resolve(args.from)] : backupFiles(dir);
  if (files.length === 0) {
    console.error(`\nNo backups found in ${dir}\n`);
    process.exit(1);
  }

  /* ── what is missing ─────────────────────────────────────────────────── */
  if (!args.order) {
    console.log(`\nLive database: ${dbPath}`);
    console.log(`Backups:       ${dir}\n`);
    console.log("Orders in a backup but NOT in the live database:\n");

    /* COMPARED ON WHO AND WHEN, NEVER ON THE ORDER NUMBER.
     *
     * The first version of this compared numbers. Run on a shop that had just
     * been renumbered, it listed twenty-six "missing" orders of which three
     * were actually gone: every pre-renumber number looks missing, because
     * the order now carries a different one. Restoring from that list would
     * have put a second copy of a living order into the database.
     *
     * Phone, date and garment count identify an order across a renumber.
     * They are counted rather than set-matched, so a client who ordered twice
     * on one day is not reported as having lost one. */
    const fingerprint = (o: OrderRow) =>
      `${o.client_phone}|${o.order_date}|${o.items}`;

    const remaining = new Map<string, number>();
    for (const o of live
      .prepare(
        `SELECT o.order_date, c.phone AS client_phone,
                (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS items
           FROM orders o JOIN clients c ON c.id = o.client_id`,
      )
      .all() as OrderRow[]) {
      const key = fingerprint(o);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }

    const counted = new Set<string>();
    const missing: { o: OrderRow; file: string }[] = [];
    for (const file of files) {
      for (const o of ordersIn(file)) {
        const key = fingerprint(o);
        if (counted.has(key)) continue;
        counted.add(key);
        const have = remaining.get(key) ?? 0;
        if (have > 0) {
          remaining.set(key, have - 1);
          continue;
        }
        missing.push({ o, file });
      }
    }

    if (missing.length === 0) {
      console.log("  (none - nothing has been lost)");
    } else {
      for (const { o, file } of missing) {
        console.log(
          `  ${String(o.order_no).padEnd(12)} ${String(o.order_date).padEnd(12)}` +
            ` ${String(o.client_name).padEnd(22)} ${o.items} garment(s)` +
            `   [${path.basename(file)}]`,
        );
      }
      console.log(
        `\n  The number shown is the one it had in that backup. If the shop` +
          `\n  has been renumbered since, that number may belong to something` +
          `\n  else now - the restore checks and refuses rather than clash.`,
      );
    }
    console.log(
      `\nTo put one back:  npm run db:restore-order -- --order <number>\n`,
    );
    live.close();
    return;
  }

  /* ── find it ─────────────────────────────────────────────────────────── */
  /* An order deleted BEFORE a renumber leaves no gap - the renumber closes
     it, and its old number now belongs to a living order. Refusing is right,
     but refusing without saying what to do instead leaves somebody stuck
     holding a backup they cannot use. */
  if (liveNumbers.has(args.order) && !args.as) {
    console.error(
      `\nOrder ${args.order} already exists in the live database.` +
        `\n\nIf the shop was renumbered after this order was deleted, that` +
        `\nnumber now belongs to something else. Put it back under a free` +
        `\nnumber instead:` +
        `\n\n  npm run db:restore-order -- --order ${args.order} --as ${nextFreeNumber(live)}` +
        `\n`,
    );
    process.exit(1);
  }

  if (args.as && liveNumbers.has(args.as)) {
    console.error(`\nNumber ${args.as} is already in use. Pick another.\n`);
    process.exit(1);
  }

  let source: string | null = null;
  let order: OrderRow | null = null;
  for (const file of files) {
    const hit = ordersIn(file).find((o) => String(o.order_no) === args.order);
    if (hit) {
      source = file;
      order = hit;
      break;
    }
  }

  if (!order || !source) {
    console.error(`\nNo backup contains order ${args.order}.\n`);
    process.exit(1);
  }

  const back = new Database(source, { readonly: true, fileMustExist: true });
  const items = back
    .prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id")
    .all(order.id) as Record<string, unknown>[];
  const payments = back
    .prepare("SELECT * FROM payments WHERE order_id = ?")
    .all(order.id) as Record<string, unknown>[];
  const charges = back
    .prepare("SELECT * FROM order_charges WHERE order_id = ?")
    .all(order.id) as Record<string, unknown>[];
  const events = back
    .prepare("SELECT * FROM order_status_events WHERE order_id = ?")
    .all(order.id) as Record<string, unknown>[];
  const snapshotsFor = (itemId: number) =>
    back
      .prepare("SELECT * FROM order_item_measurements WHERE order_item_id = ?")
      .all(itemId) as Record<string, unknown>[];
  const snapshotCount = items.reduce(
    (n, it) => n + snapshotsFor(Number(it.id)).length,
    0,
  );

  console.log(`\nFrom:   ${path.basename(source)}`);
  console.log(`Order:  ${order.order_no}  ${order.order_date}`);
  console.log(`Client: ${order.client_name}  ${order.client_phone}`);
  console.log(`\n  ${items.length} garment(s):`);
  for (const it of items) {
    console.log(
      `    ${String(it.garment_label).padEnd(16)} x${it.quantity}` +
        `  Rs ${Number(it.stitching_rate_paise) / 100}` +
        `${it.item_notes ? `  (${it.item_notes})` : ""}`,
    );
  }
  console.log(
    `  ${snapshotCount} measurement(s), ${payments.length} payment(s), ` +
      `${charges.length} charge(s), ${events.length} status change(s)`,
  );

  if (!args.yes) {
    console.log(
      `\n  Nothing has been changed.` +
        `\n  To put it back:  npm run db:restore-order -- --order ${args.order} --yes\n`,
    );
    back.close();
    live.close();
    return;
  }

  /* A backup of the live database first, as everywhere else. */
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const target = path.resolve(dir, `before-restore-${stamp}.db`);
  await live.backup(target);
  console.log(`\n  Backed up to ${target}`);

  /* The client: match the one already here rather than making a second copy
     of the same person. Phone first - it is what he searches by - then name. */
  let clientId = (
    live
      .prepare("SELECT id FROM clients WHERE phone = ? LIMIT 1")
      .get(order.client_phone) as { id: number } | undefined
  )?.id;
  if (!clientId) {
    clientId = (
      live
        .prepare("SELECT id FROM clients WHERE name = ? LIMIT 1")
        .get(order.client_name) as { id: number } | undefined
    )?.id;
  }
  let clientRestored = false;
  if (!clientId) {
    const backClient = back
      .prepare("SELECT * FROM clients WHERE id = ?")
      .get(order.client_id) as Record<string, unknown>;
    clientId = insert(
      live,
      "clients",
      copyRow(backClient, columnsOf(live, "clients"), {}),
    );
    clientRestored = true;
  }

  const orderCols = columnsOf(live, "orders");
  const itemCols = columnsOf(live, "order_items");
  const snapCols = columnsOf(live, "order_item_measurements");
  const payCols = columnsOf(live, "payments");
  const chargeCols = columnsOf(live, "order_charges");
  const eventCols = columnsOf(live, "order_status_events");

  const newOrderId = live.transaction(() => {
    const oid = insert(
      live,
      "orders",
      copyRow(order as Record<string, unknown>, orderCols, {
        client_id: clientId,
        /* --as puts it back under a free number, for when the shop was
           renumbered after the deletion and the old one is taken. */
        order_no: args.as ?? order.order_no,
      }),
    );

    for (const it of items) {
      const iid = insert(
        live,
        "order_items",
        copyRow(it, itemCols, { order_id: oid }),
      );
      for (const snap of snapshotsFor(Number(it.id))) {
        insert(
          live,
          "order_item_measurements",
          copyRow(snap, snapCols, { order_item_id: iid }),
        );
      }
    }
    for (const p of payments) {
      insert(live, "payments", copyRow(p, payCols, { order_id: oid }));
    }
    for (const c of charges) {
      insert(live, "order_charges", copyRow(c, chargeCols, { order_id: oid }));
    }
    for (const e of events) {
      insert(
        live,
        "order_status_events",
        copyRow(e, eventCols, { order_id: oid }),
      );
    }
    return oid;
  })();

  const ok = (live.pragma("integrity_check") as { integrity_check: string }[])[0]
    .integrity_check;
  const orphans = live.pragma("foreign_key_check") as unknown[];
  const backItems = (
    live
      .prepare("SELECT COUNT(*) c FROM order_items WHERE order_id = ?")
      .get(newOrderId) as { c: number }
  ).c;

  back.close();
  live.close();

  console.log(
    `\n  Restored as ${args.as ?? order.order_no}` +
      `${args.as ? ` (it was ${order.order_no})` : ""}` +
      ` with ${backItems} garment(s).` +
      `${clientRestored ? "\n  The client was gone too, and came back with it." : ""}` +
      `\n  integrity_check: ${ok}, foreign_key_check: ${orphans.length === 0 ? "clean" : "PROBLEMS"}\n`,
  );

  if (ok !== "ok" || orphans.length !== 0 || backItems !== items.length) {
    throw new Error("the database is not in the state it should be - restore the backup");
  }
}

main().catch((error) => {
  console.error("\nFAILED:", error instanceof Error ? error.message : error);
  console.error("Nothing was half-done: the restore runs as one transaction.\n");
  process.exit(1);
});
