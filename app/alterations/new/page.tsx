import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { CATEGORY_LABELS, clients, orders } from "@/db/schema";
import { listGarmentTypes, nextOrderNo } from "@/lib/orders";
import { formatDate, today } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { AlterationForm } from "@/components/alteration-form";
import { requireUnlocked } from "@/lib/security";

export const dynamic = "force-dynamic";

/* Taking in a repair, which is not the same job as taking an order.
 *
 * The garment is on the counter. Nothing needs measuring, nothing needs
 * cutting, and the instruction is a sentence. So this screen asks four things
 * and the new-order screen is left alone for new work. */
export default async function NewAlterationPage() {
  await requireUnlocked();

  const people = db
    .select({
      id: clients.id,
      name: clients.name,
      phone: clients.phone,
    })
    .from(clients)
    .orderBy(desc(clients.updatedAt))
    .all();

  /* Their past NEW orders, so "was this ours?" is a dropdown rather than a
     memory test. Alterations are left out - you do not alter an alteration,
     you alter the garment it was made from. */
  const past = db
    .select({
      id: orders.id,
      clientId: orders.clientId,
      orderNo: orders.orderNo,
      orderDate: orders.orderDate,
      /* Plain SQL text, not interpolated identifiers: drizzle renders
         ${orders.id} as a qualified column that does not correlate with the
         outer query here, and the subquery silently returned nothing. */
      garments: sql<string>`COALESCE((
        SELECT GROUP_CONCAT(oi.garment_label, ', ')
          FROM order_items oi WHERE oi.order_id = orders.id
      ), '')`,
    })
    .from(orders)
    .where(eq(orders.kind, "order"))
    .orderBy(desc(orders.orderDate))
    .all();

  const byClient = new Map<number, typeof past>();
  for (const row of past) {
    const list = byClient.get(row.clientId) ?? [];
    /* Six is plenty: anything older than his last half-dozen orders is not
       what he is holding. */
    if (list.length < 6) list.push(row);
    byClient.set(row.clientId, list);
  }

  const garments = listGarmentTypes().map((type) => ({
    id: type.id,
    name: type.name,
    categoryLabel: CATEGORY_LABELS[type.category],
  }));

  return (
    <>
      <PageHeader
        title="Take in an alteration"
        subtitle="Whose it is, what needs doing, and when they can collect."
      />
      <AlterationForm
        people={people.map((p) => ({
          ...p,
          pastOrders: (byClient.get(p.id) ?? []).map((o) => ({
            id: o.id,
            orderNo: o.orderNo,
            orderDate: formatDate(o.orderDate),
            garments: o.garments || "—",
          })),
        }))}
        garments={garments}
        today={today()}
        suggestedOrderNo={nextOrderNo()}
      />
    </>
  );
}
