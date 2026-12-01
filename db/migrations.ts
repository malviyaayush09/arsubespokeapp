import type BetterSqlite3 from "better-sqlite3";

/* Schema changes for a database that already has a shop's work in it.
 *
 * `drizzle-kit push` cannot be used for this. To add a column it rebuilds the
 * whole table, and rebuilding `orders` or `order_items` fails outright on the
 * foreign keys `order_item_measurements` holds into them — we hit exactly that
 * ("FOREIGN KEY constraint failed") adding the tailor column. On a laptop in a
 * shop, halfway through an unattended update, that is the worst possible place
 * to discover it.
 *
 * So every schema change is written by hand here, using ALTER TABLE, which
 * touches nothing but the one table.
 *
 * Two rules for anything added below:
 *
 *   1. IDEMPOTENT. Check before you act. A migration may meet a database that
 *      already has the change (this one did, applied by hand during
 *      development), and it must then do nothing rather than fail.
 *   2. ADDITIVE. Add columns and tables. Do not drop or rename anything a
 *      previous version still reads, because a rollback puts that older code
 *      back in front of this same database.
 */

export type MigrationDb = BetterSqlite3.Database;

export type Migration = {
  /** Sortable and permanent. Never renumber a released one. */
  id: string;
  description: string;
  run: (db: MigrationDb) => void;
};

export function hasTable(db: MigrationDb, table: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined;
}

export function hasColumn(db: MigrationDb, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  return cols.some((c) => c.name === column);
}

export const MIGRATIONS: Migration[] = [
  {
    id: "0001_garment_default_rates",
    description: "House stitching and fabric rates per garment type",
    run: (db) => {
      if (!hasColumn(db, "garment_types", "default_stitching_paise")) {
        db.exec(
          "ALTER TABLE garment_types ADD COLUMN default_stitching_paise INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(db, "garment_types", "default_fabric_paise")) {
        db.exec(
          "ALTER TABLE garment_types ADD COLUMN default_fabric_paise INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    id: "0002_tailors",
    description: "Tailors, and which of them is making each garment",
    run: (db) => {
      if (!hasTable(db, "tailors")) {
        db.exec(`
          CREATE TABLE tailors (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            phone TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            sort_order INTEGER NOT NULL DEFAULT 0
          )
        `);
        db.exec("CREATE INDEX tailors_active_idx ON tailors (is_active)");
      }
      if (!hasColumn(db, "order_items", "tailor_id")) {
        /* SQLite allows ADD COLUMN with REFERENCES as long as the default is
           NULL, which is what we want anyway: existing garments predate the
           idea of an assigned tailor. */
        db.exec(
          "ALTER TABLE order_items ADD COLUMN tailor_id INTEGER REFERENCES tailors(id) ON DELETE SET NULL",
        );
      }
    },
  },
  {
    id: "0003_measurement_groups",
    description:
      "Shared measurement groups: garment types that inherit their fields",
    run: (db) => {
      /* See the long note on garmentTypes in db/schema.ts. Arsu measures by
         body half, not by garment: eleven numbers for the upper body serve
         eight garments, eight for the lower body serve four. A measurement
         group is a garment type carrying is_template, and every real garment
         inherits that group's fields.

         Purely additive. Existing rows get NULL and 0, which means "owns its
         own fields" - precisely how the app behaved before - so this cannot
         disturb a shop already using it, and older code restored by a
         rollback simply ignores both columns. */
      if (!hasColumn(db, "garment_types", "inherits_from_id")) {
        db.exec(
          "ALTER TABLE garment_types ADD COLUMN inherits_from_id INTEGER REFERENCES garment_types(id) ON DELETE SET NULL",
        );
      }
      if (!hasColumn(db, "garment_types", "is_template")) {
        db.exec(
          "ALTER TABLE garment_types ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    id: "0004_garment_type_groups",
    description: "Link table: which measurement groups a garment draws from",
    run: (db) => {
      /* Supersedes the inherits_from_id column that 0003 adds. A garment can
         belong to TWO groups - Tuxedo, 3pcs and 2pcs Suit are coat and
         trousers together, so they carry all nineteen numbers - and a single
         column cannot say that.

         0003 is left exactly as released rather than renumbered: a migration
         that has gone out must never change, or two databases can disagree
         about what "0003" meant. The column it adds is simply unused, which
         costs nothing. */
      if (!hasTable(db, "garment_type_groups")) {
        db.exec(`
          CREATE TABLE garment_type_groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            garment_type_id INTEGER NOT NULL REFERENCES garment_types(id) ON DELETE CASCADE,
            group_id INTEGER NOT NULL REFERENCES garment_types(id) ON DELETE CASCADE,
            sort_order INTEGER NOT NULL DEFAULT 0
          )
        `);
        db.exec(
          "CREATE UNIQUE INDEX garment_type_groups_idx ON garment_type_groups (garment_type_id, group_id)",
        );
        db.exec(
          "CREATE INDEX garment_type_groups_group_idx ON garment_type_groups (group_id)",
        );
      }
    },
  },
  {
    id: "0005_his_bill",
    description: "GST number, trial date, and fabric as one amount per order",
    run: (db) => {
      /* Three things his own order sheet has and this app did not.
       *
       * FABRIC IS ONE AMOUNT. His bill reads stitching 3,600 plus Fabric
       * 9,400 equals 13,000 - a single cloth figure for the whole job, not a
       * rate per garment. The per-garment fabric column stays, because orders
       * already written used it and rule 2 of migrations is additive, but
       * nothing will ask him for it any more.
       *
       * TRIAL DATE is its own row on his sheet, separate from Delivery. A
       * trial is a second appointment, and an app that cannot record it sends
       * him back to paper for the one thing he must not forget.
       *
       * GST NUMBER sits under the client's contact details on his sheet,
       * blank for most people and needed for the ones who ask for a bill. */
      if (!hasColumn(db, "clients", "gst_no")) {
        db.exec("ALTER TABLE clients ADD COLUMN gst_no TEXT");
      }
      if (!hasColumn(db, "orders", "trial_date")) {
        db.exec("ALTER TABLE orders ADD COLUMN trial_date TEXT");
      }
      if (!hasColumn(db, "orders", "fabric_paise")) {
        db.exec(
          "ALTER TABLE orders ADD COLUMN fabric_paise INTEGER NOT NULL DEFAULT 0",
        );
      }
    },
  },
  {
    id: "0006_fabric_in_one_place",
    description: "Fold per-garment fabric money into the order's single fabric amount",
    run: (db) => {
      /* There were two places cloth money could go, and that is one too many.
       *
       * 0005 added orders.fabric_paise - one amount for the job, the way his
       * bill reads - but left order_items.fabric_rate_paise in the line
       * total, so a garment could carry cloth money AND the order could carry
       * cloth money, each printing on a different part of the bill. He said
       * it plainly: he could not tell where to put the fabric rate or how it
       * was worked out.
       *
       * Fold the per-garment money up into the order and zero it. The grand
       * total is unchanged by construction - what was
       * sum((stitch + fabric) * qty) + order_fabric becomes
       * sum(stitch * qty) + (order_fabric + sum(fabric * qty)) - so no bill
       * already printed disagrees with the app afterwards.
       *
       * The COLUMN stays. Migrations here are additive (rule 2), dropping it
       * would mean a table rebuild, and order_item_measurements holds foreign
       * keys that make rebuilding order_items unpleasant. Nothing reads it
       * any more.
       *
       * Idempotent because it only moves rows that still hold money and zeros
       * them in the same statement: a second run finds nothing above zero. */
      db.exec(`
        UPDATE orders SET fabric_paise = fabric_paise + COALESCE((
          SELECT SUM(oi.fabric_rate_paise * oi.quantity)
            FROM order_items oi
           WHERE oi.order_id = orders.id
             AND oi.fabric_rate_paise > 0
        ), 0)
        WHERE EXISTS (
          SELECT 1 FROM order_items oi
           WHERE oi.order_id = orders.id AND oi.fabric_rate_paise > 0
        )
      `);
      db.exec("UPDATE order_items SET fabric_rate_paise = 0 WHERE fabric_rate_paise > 0");
    },
  },
  {
    id: "0007_alterations",
    description: "Mark a job as new work or an alteration, and link it to the original",
    run: (db) => {
      /* A client walks in with a garment that no longer fits. That is a job
       * with a client, a price and a day to collect - an order in every way
       * except three: there is nothing to measure, nothing to cut, and the
       * instruction is a sentence rather than a set of numbers.
       *
       * So it is an order with a kind, not a second table. One day book, one
       * set of reports, one way to take a payment.
       *
       * alteration_of_id points at the order the garment came from when the
       * shop made it, which is most of the time and is how he knows whether
       * to charge. ON DELETE SET NULL: deleting a three-year-old order should
       * not take this year's alteration with it. */
      if (!hasColumn(db, "orders", "kind")) {
        db.exec(
          "ALTER TABLE orders ADD COLUMN kind TEXT NOT NULL DEFAULT 'order'",
        );
      }
      /* A REFERENCES clause is allowed in ALTER TABLE ADD COLUMN only when the
         default is NULL, which it is - see the note on 0003. */
      if (!hasColumn(db, "orders", "alteration_of_id")) {
        db.exec(
          "ALTER TABLE orders ADD COLUMN alteration_of_id INTEGER REFERENCES orders(id) ON DELETE SET NULL",
        );
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS orders_kind_idx ON orders (kind)",
      );
    },
  },
  {
    id: "0008_one_back_pocket",
    description: "Drop the duplicate Hip pockets field, which is the back pocket",
    run: (db) => {
      /* On a trouser the hip pocket IS the back pocket. Seeding both asked
       * the same question twice on the same card, and the person cutting had
       * to decide which one was meant.
       *
       * Anything already answered moves across first, and ONLY into a blank -
       * where both were filled in, the one he wrote under "Back pockets"
       * wins, because that is the wording on his own sheet. Then the field
       * goes, and only if nothing is left pointing at it: a migration that
       * silently discards an answer somebody typed is not a tidy-up. */
      const dupes = db
        .prepare(
          `SELECT f.id FROM measurement_fields f
             JOIN garment_types g ON g.id = f.garment_type_id
            WHERE f.code = 'lo_hip_pockets'`,
        )
        .all() as { id: number }[];

      for (const { id } of dupes) {
        const keeper = db
          .prepare(
            `SELECT k.id FROM measurement_fields k
               JOIN measurement_fields d ON d.garment_type_id = k.garment_type_id
              WHERE k.code = 'lo_back_pockets' AND d.id = ?`,
          )
          .get(id) as { id: number } | undefined;

        if (keeper) {
          db.prepare(
            `UPDATE measurement_values SET field_id = ?
              WHERE field_id = ?
                AND NOT EXISTS (
                  SELECT 1 FROM measurement_values v2
                   WHERE v2.set_id = measurement_values.set_id
                     AND v2.field_id = ?
                     AND COALESCE(v2.value_text, '') <> ''
                )`,
          ).run(keeper.id, id, keeper.id);
        }

        /* Snapshots on past orders keep their own frozen label and value
           whatever happens here - field_id is ON DELETE SET NULL - so an
           order already written still prints exactly what was cut. */
        const left = (
          db
            .prepare("SELECT COUNT(*) c FROM measurement_values WHERE field_id = ?")
            .get(id) as { c: number }
        ).c;

        if (left === 0) {
          db.prepare("DELETE FROM measurement_fields WHERE id = ?").run(id);
        }
      }
    },
  },
  {
    id: "0009_alteration_lines",
    description: "Let one order hold both new work and repairs, so a visit is one bill",
    run: (db) => {
      /* A client brings two shirts to be taken in and orders a kurta. That
       * is one visit, one conversation and one payment, and it should be one
       * bill - not an order and an alteration with their balances kept
       * apart.
       *
       * The flag goes on the LINE, so an order can hold both. Orders that
       * are entirely repairs keep orders.kind = 'alteration' and get every
       * line flagged here, which means one rule now finds every repair in
       * the shop: any order holding at least one flagged line. */
      if (!hasColumn(db, "order_items", "is_alteration")) {
        db.exec(
          "ALTER TABLE order_items ADD COLUMN is_alteration INTEGER NOT NULL DEFAULT 0",
        );
      }
      db.exec(`
        UPDATE order_items SET is_alteration = 1
         WHERE is_alteration = 0
           AND order_id IN (SELECT id FROM orders WHERE kind = 'alteration')
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS order_items_alteration_idx ON order_items (is_alteration)",
      );
    },
  },
  {
    id: "0010_client_title",
    description: "Mr / Mrs / Ms, kept beside the name rather than inside it",
    run: (db) => {
      /* His sheet reads "Mr Pratheek B". Typing the title into the name field
       * would work until the day he looks for somebody: every client filed
       * under M, and a search for "Pratheek" finding nothing useful. So it is
       * its own column, blank for everybody who has one already. */
      if (!hasColumn(db, "clients", "title")) {
        db.exec("ALTER TABLE clients ADD COLUMN title TEXT");
      }
    },
  },
];
