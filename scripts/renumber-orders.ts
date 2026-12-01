/* Renumber every existing order from the shop's own first number.
 *
 *   npm run db:renumber          -- shows the old -> new list, changes nothing
 *   npm run db:renumber -- --yes -- does it
 *
 * The app only ever numbers NEW orders, deliberately: a bill in a client's
 * hand cannot be renumbered, and paper that disagrees with the app is worse
 * than an odd-looking number. This is the one-off for the other case - a
 * shop that has been trying the app out, whose order numbers are practice
 * records nobody is holding.
 *
 * Oldest first by order date, so the sequence runs the way the work did.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { resolveDbPath } from "./db-path";

const DEFAULT_START = 1101;

const go = process.argv.slice(2).includes("--yes");

function backupDirFor(dbPath: string) {
  return (
    process.env.ARSU_BACKUP_DIR ??
    path.join(path.dirname(dbPath), "..", "backups")
  );
}

type Row = { id: number; orderNo: string; orderDate: string; kind: string };

async function main() {
  const dbPath = resolveDbPath();
  const backupDir = backupDirFor(dbPath);

  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma("foreign_keys = ON");

  const startRaw = (
    db.prepare("SELECT value FROM settings WHERE key = 'order_no_start'").get() as
      | { value: string }
      | undefined
  )?.value;
  const start = Math.max(1, Math.trunc(Number(startRaw) || DEFAULT_START));

  /* Oldest first. id breaks ties so two orders taken on one day keep the
     order they were written in. */
  const rows = db
    .prepare(
      `SELECT id, order_no AS orderNo, order_date AS orderDate, kind
         FROM orders ORDER BY order_date ASC, id ASC`,
    )
    .all() as Row[];

  console.log(`\nDatabase: ${dbPath}`);
  console.log(`Starting from: ${start}\n`);

  if (rows.length === 0) {
    console.log("  There are no orders to renumber.\n");
    db.close();
    return;
  }

  const plan = rows.map((row, index) => ({
    ...row,
    next: String(start + index),
  }));
  const changing = plan.filter((p) => p.orderNo !== p.next);

  for (const p of plan) {
    const mark = p.orderNo === p.next ? "   (unchanged)" : "";
    console.log(
      `  ${p.orderDate}  ${p.orderNo.padEnd(12)} ->  ${p.next.padEnd(8)}` +
        `${p.kind === "alteration" ? " alteration" : ""}${mark}`,
    );
  }

  console.log(
    `\n  ${rows.length} order(s), ${changing.length} would change.`,
  );

  if (changing.length === 0) {
    console.log("  Nothing to do.\n");
    db.close();
    return;
  }

  if (!go) {
    console.log(
      "  Nothing has been changed." +
        "\n  To go ahead:  npm run db:renumber -- --yes\n",
    );
    db.close();
    return;
  }

  /* A backup first, every time, with no way to opt out. Order numbers are
     how a paper bill and this database find each other. */
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const target = path.resolve(backupDir, `before-renumber-${stamp}.db`);
  await db.backup(target);

  const check = new Database(target, { readonly: true });
  const integrity = (
    check.pragma("integrity_check") as { integrity_check: string }[]
  )[0].integrity_check;
  const saved = check.prepare("SELECT COUNT(*) c FROM orders").get() as {
    c: number;
  };
  check.close();
  if (integrity !== "ok") {
    throw new Error(`the backup failed its integrity check: ${integrity}`);
  }
  console.log(`\n  Backed up to ${target} (${saved.c} orders, integrity ok)`);

  db.transaction(() => {
    /* TWO PASSES, and the first one is not optional.
     *
     * order_no carries a unique index. Renumbering 1000 -> 1101 while some
     * other order is already 1101 fails halfway through, and which orders
     * were already moved depends on the order of the loop. Parking every row
     * on a value nothing else can hold makes the second pass collision-free
     * whatever the old numbers were. */
    const park = db.prepare("UPDATE orders SET order_no = ? WHERE id = ?");
    for (const p of plan) park.run(`renumbering-${p.id}`, p.id);
    for (const p of plan) park.run(p.next, p.id);
  })();

  const after = db
    .prepare("SELECT order_no AS orderNo FROM orders ORDER BY CAST(order_no AS INTEGER)")
    .all() as { orderNo: string }[];
  const distinct = new Set(after.map((r) => r.orderNo)).size;

  const ok = (db.pragma("integrity_check") as { integrity_check: string }[])[0]
    .integrity_check;
  const orphans = db.pragma("foreign_key_check") as unknown[];
  db.close();

  console.log(
    `\n  Renumbered ${plan.length}: ${after[0]?.orderNo} to ${after[after.length - 1]?.orderNo}` +
      `\n  all different: ${distinct === after.length ? "yes" : "NO - DUPLICATES"}` +
      `\n  integrity_check: ${ok}, foreign_key_check: ${orphans.length === 0 ? "clean" : "PROBLEMS"}`,
  );

  if (distinct !== after.length || ok !== "ok" || orphans.length !== 0) {
    throw new Error("the database is not in the state it should be - restore the backup");
  }

  console.log(
    "\n  Done. Any bill already printed now shows a different number from" +
      "\n  the app - if a client is holding one, write the new number on it.\n",
  );
}

main().catch((error) => {
  console.error("\nFAILED:", error instanceof Error ? error.message : error);
  console.error("Nothing was half-done: the renumber runs as one transaction.\n");
  process.exit(1);
});
