import Link from "next/link";
import { listOrders } from "@/lib/orders";
import { formatDate, today } from "@/lib/format";
import { formatPaise } from "@/lib/money";
import { STATUS_LABELS } from "@/db/schema";
import { PageHeader } from "@/components/ui";
import { requireUnlocked } from "@/lib/security";

export const dynamic = "force-dynamic";

/* Repairs, kept apart from new work.
 *
 * They behave differently enough to be worth their own list: they are taken
 * in and collected within days, they are often free, and a shirt waiting on
 * the rail for a client to come back is a different kind of thing to a
 * sherwani being made. Mixed into Orders they were noise in both directions. */
export default async function AlterationsPage() {
  await requireUnlocked();

  const rows = listOrders({ kind: "alteration" });
  const now = today();

  const open = rows.filter((r) => r.status !== "delivered" && r.status !== "cancelled");
  const done = rows.filter((r) => r.status === "delivered" || r.status === "cancelled");

  return (
    <>
      <PageHeader
        title="Alterations"
        subtitle="Garments brought in to be put right."
        action={
          <Link href="/alterations/new" className="btn-primary btn-sm">
            Take in an alteration
          </Link>
        }
      />

      {rows.length === 0 ? (
        <div className="card p-8 text-center">
          <p className="text-muted">Nothing in for alteration.</p>
          <Link href="/alterations/new" className="btn-primary btn-sm mt-4 inline-block">
            Take one in
          </Link>
        </div>
      ) : (
        <div className="space-y-6">
          <Section title="In the shop" rows={open} now={now} empty="Nothing waiting." />
          {done.length > 0 ? (
            <Section title="Collected" rows={done} now={now} empty="" />
          ) : null}
        </div>
      )}
    </>
  );
}

function Section({
  title,
  rows,
  now,
  empty,
}: {
  title: string;
  rows: ReturnType<typeof listOrders>;
  now: string;
  empty: string;
}) {
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold tracking-wide text-muted uppercase">
        {title}
      </h2>
      {rows.length === 0 ? (
        <div className="card p-4 text-sm text-muted">{empty}</div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-bone">
                <th className="th">Slip</th>
                <th className="th">Client</th>
                <th className="th">What needs doing</th>
                <th className="th">Collect</th>
                <th className="th">Stage</th>
                <th className="th text-right">Charge</th>
                <th className="th text-right">Balance</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const late =
                  row.promisedDate !== null &&
                  row.promisedDate < now &&
                  row.status !== "delivered";
                return (
                  <tr key={row.id} className="hover:bg-bone">
                    <td className="td font-medium">
                      <Link href={`/orders/${row.id}`} className="hover:text-gold">
                        {row.orderNo}
                      </Link>
                      <div className="text-xs text-muted">
                        {formatDate(row.orderDate)}
                      </div>
                    </td>
                    <td className="td">
                      <Link
                        href={`/clients/${row.clientId}`}
                        className="hover:text-gold"
                      >
                        {row.clientName}
                      </Link>
                    </td>
                    <td className="td text-ink-2">
                      {row.workNotes || row.garments}
                      {row.workNotes && row.garments ? (
                        <div className="text-xs text-muted">{row.garments}</div>
                      ) : null}
                    </td>
                    <td className="td">
                      {row.promisedDate ? (
                        <span className={late ? "font-medium text-danger" : ""}>
                          {formatDate(row.promisedDate)}
                        </span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="td">
                      <span className="chip bg-line/60 text-ink-2">
                        {STATUS_LABELS[row.status]}
                      </span>
                    </td>
                    <td className="td text-right tabular-nums">
                      {row.totalPaise > 0 ? (
                        formatPaise(row.totalPaise)
                      ) : (
                        <span className="text-muted">Free</span>
                      )}
                    </td>
                    <td className="td text-right tabular-nums">
                      {row.balancePaise > 0 ? (
                        <span className="font-medium text-danger">
                          {formatPaise(row.balancePaise)}
                        </span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
