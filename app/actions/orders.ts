"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  clients,
  garmentTypes,
  measurementSets,
  measurementValues,
  orderCharges,
  orderItemMeasurements,
  orderItems,
  orderStatusEvents,
  orders,
  payments,
  ORDER_STATUSES,
  PAYMENT_METHODS,
  type OrderStatus,
} from "@/db/schema";
import { nextOrderNo, orderNoTaken } from "@/lib/orders";
import {
  getFieldsFor,
  getMergedValues,
  getOwnMeasurementFields,
} from "@/lib/measurements";
import { parseMeasurement } from "@/lib/measure";
import { parseRupeesToPaise } from "@/lib/money";
import { today } from "@/lib/format";

export type ActionState = { error?: string };

const ok: ActionState = {};

function touch(orderId: number) {
  db.update(orders).set({ updatedAt: new Date() }).where(eq(orders.id, orderId)).run();
  revalidatePath("/");
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
}

/**
 * Copies the client's latest measurements onto a brand-new order item.
 *
 * This is the snapshot rule from db/schema.ts made concrete: values are copied
 * along with their label and unit, never referenced. Fields with nothing saved
 * yet are still written as blank rows, so the cutting card shows every line the
 * garment needs and Arsu can see at a glance what is missing.
 */
function snapshotMeasurements(
  orderItemId: number,
  garmentTypeId: number,
  clientId: number,
) {
  const fields = getFieldsFor(garmentTypeId);
  if (fields.length === 0) return;

  /* Merged across the garment's measurement groups, so a Shirt and a Kurta
     both pick up the one upper-body measuring session, and a suit picks up
     both halves. */
  const savedValues = getMergedValues(clientId, garmentTypeId);

  db.insert(orderItemMeasurements)
    .values(
      fields.map((field, index) => {
        const saved = savedValues[field.id];
        return {
          orderItemId,
          fieldId: field.id,
          fieldCode: field.code,
          fieldLabel: field.label,
          unit: field.unit,
          valueText: saved?.valueText ?? "",
          valueNum: saved?.valueNum ?? null,
          sortOrder: field.sortOrder || index * 10,
        };
      }),
    )
    .run();
}

/* ── create ───────────────────────────────────────────────────────────── */

const CreateOrder = z.object({
  /* Zero means "a new client, named below". An order for someone who has
     never been here before is the commonest thing that happens at a counter,
     and it should not require a detour through a different screen first. */
  clientId: z.coerce.number().int().min(0),
  orderDate: z.string().min(1, "Order date is required"),
  trialDate: z.string().optional(),
  promisedDate: z.string().optional(),
  internalNotes: z.string().trim().optional(),
  /* Blank means "number it for me". A shop that already writes its own
     numbers in a book should be able to keep doing that, and a shop that
     does not should never have to think about it. */
  orderNo: z.string().trim().max(40, "Order number is too long").optional(),
});

export async function createOrder(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = CreateOrder.safeParse({
    clientId: formData.get("clientId"),
    orderDate: formData.get("orderDate") || today(),
    trialDate: formData.get("trialDate") ?? "",
    promisedDate: formData.get("promisedDate") ?? "",
    internalNotes: formData.get("internalNotes") ?? "",
    orderNo: formData.get("orderNo") ?? "",
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Check the form" };
  }

  const garmentIds = formData
    .getAll("garmentTypeIds")
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (garmentIds.length === 0) {
    return { error: "Pick at least one garment" };
  }

  const { orderDate, trialDate, promisedDate, internalNotes } = parsed.data;

  /* ── who it is for ──────────────────────────────────────────────────────
   *
   * Either an existing client, or one created here and now. Previously the
   * form sent him to Clients -> New client, which saved and landed him on
   * the client's page, from where he had to find his way back to New order.
   * Four screens for what is one sheet of paper. */
  let clientId = parsed.data.clientId;
  if (!clientId) {
    const newName = String(formData.get("newClientName") ?? "").trim();
    const newPhone = String(formData.get("newClientPhone") ?? "").trim();
    if (!newName) return { error: "Type the client's name" };
    if (!newPhone) return { error: `Add a phone number for ${newName}` };

    const created = db
      .insert(clients)
      .values({
        title: String(formData.get("newClientTitle") ?? "").trim() || null,
        name: newName,
        phone: newPhone,
      })
      .returning({ id: clients.id })
      .get();
    clientId = created.id;
  }

  /* ── measurements taken at the counter ──────────────────────────────────
   *
   * Saved BEFORE the order is built, because building it snapshots whatever
   * the client measures today. Written per group, exactly as the measuring
   * screen does, so numbers taken here serve every other garment too - take
   * an upper body for a shirt now and the kurta next month is already
   * measured. */
  const measuredGroupIds = formData
    .getAll("measuredGroupIds")
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);

  for (const groupId of measuredGroupIds) {
    const fields = getOwnMeasurementFields(groupId);
    const entered = fields
      .map((field) => {
        const raw = formData.get(`m_${field.id}`);
        if (raw === null) return null;
        const { text, num } = parseMeasurement(String(raw));
        if (text === "") return null;
        return { fieldId: field.id, valueText: text, valueNum: num };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    if (entered.length === 0) continue;

    db.transaction((tx) => {
      const set = tx
        .insert(measurementSets)
        .values({ clientId, garmentTypeId: groupId, takenOn: orderDate })
        .returning({ id: measurementSets.id })
        .get();
      tx.insert(measurementValues)
        .values(entered.map((row) => ({ ...row, setId: set.id })))
        .run();
    });
  }

  /* Left blank - or cleared out - falls back to the running sequence. The
     fallback is computed here rather than trusted from the form, so a stale
     page open since yesterday cannot reuse a number taken since. */
  const orderNo =
    parsed.data.orderNo && parsed.data.orderNo !== ""
      ? parsed.data.orderNo
      : nextOrderNo();

  if (orderNoTaken(orderNo)) {
    return { error: `Order number ${orderNo} is already used by another order.` };
  }

  /* One transaction: an order that exists without its garments, or garments
     without their cutting card, is worse than no order at all. */
  const orderId = db.transaction((tx) => {
    const order = tx
      .insert(orders)
      .values({
        orderNo,
        clientId,
        orderDate,
        trialDate: trialDate && trialDate !== "" ? trialDate : null,
        promisedDate: promisedDate && promisedDate !== "" ? promisedDate : null,
        internalNotes: internalNotes && internalNotes !== "" ? internalNotes : null,
        status: "placed",
      })
      .returning({ id: orders.id })
      .get();

    garmentIds.forEach((garmentTypeId, index) => {
      const garment = tx
        .select()
        .from(garmentTypes)
        .where(eq(garmentTypes.id, garmentTypeId))
        .get();
      if (!garment) return;

      const item = tx
        .insert(orderItems)
        .values({
          orderId: order.id,
          garmentTypeId: garment.id,
          garmentLabel: garment.name,
          quantity: 1,
          sortOrder: index * 10,
          /* House rates, copied not referenced. Raising the shirt rate next
             year must never reprice a bill already given to a client. */
          stitchingRatePaise: garment.defaultStitchingPaise,
          /* Cloth is one amount on the ORDER (see lib/orders.ts lineTotal).
             A garment never carries cloth money of its own. */
          fabricRatePaise: 0,
        })
        .returning({ id: orderItems.id })
        .get();

      snapshotMeasurements(item.id, garment.id, clientId);
    });

    tx.insert(orderStatusEvents)
      .values({ orderId: order.id, fromStatus: null, toStatus: "placed" })
      .run();

    return order.id;
  });

  revalidatePath("/");
  revalidatePath("/orders");
  redirect(`/orders/${orderId}`);
}

/**
 * Repeat an order — "another two shirts, same as last time".
 *
 * The measurements are copied from THAT ORDER'S cutting card, not from the
 * client's current profile. This is deliberate: if the last shirt was adjusted
 * at the trial, those adjustments live on the order and are the whole reason
 * it fitted. Pulling the profile instead would quietly undo them.
 *
 * Extras, discount and payments are not copied — those belonged to that
 * occasion, not to the garment.
 */
export async function repeatOrder(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const sourceId = Number(formData.get("orderId"));
  if (!Number.isFinite(sourceId)) return { error: "Unknown order" };

  const source = db.select().from(orders).where(eq(orders.id, sourceId)).get();
  if (!source) return { error: "Unknown order" };

  const sourceItems = db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, sourceId))
    .orderBy(asc(orderItems.sortOrder), asc(orderItems.id))
    .all();

  if (sourceItems.length === 0) {
    return { error: "That order has no garments to repeat" };
  }

  const newId = db.transaction((tx) => {
    const created = tx
      .insert(orders)
      .values({
        orderNo: nextOrderNo(),
        clientId: source.clientId,
        orderDate: today(),
        /* Left blank on purpose — a delivery date is a promise, and it should
           be made again rather than inherited from a finished job. */
        promisedDate: null,
        status: "placed",
        internalNotes: `Repeat of order ${source.orderNo}`,
      })
      .returning({ id: orders.id })
      .get();

    for (const item of sourceItems) {
      const copy = tx
        .insert(orderItems)
        .values({
          orderId: created.id,
          garmentTypeId: item.garmentTypeId,
          garmentLabel: item.garmentLabel,
          quantity: item.quantity,
          fabricSource: item.fabricSource,
          fabricNotes: item.fabricNotes,
          itemNotes: item.itemNotes,
          stitchingRatePaise: item.stitchingRatePaise,
          fabricRatePaise: 0,
          sortOrder: item.sortOrder,
          /* Not carried over: who makes this one is decided now. */
          tailorId: null,
        })
        .returning({ id: orderItems.id })
        .get();

      const measurements = tx
        .select()
        .from(orderItemMeasurements)
        .where(eq(orderItemMeasurements.orderItemId, item.id))
        .orderBy(asc(orderItemMeasurements.sortOrder), asc(orderItemMeasurements.id))
        .all();

      if (measurements.length > 0) {
        tx.insert(orderItemMeasurements)
          .values(
            measurements.map((m) => ({
              orderItemId: copy.id,
              fieldId: m.fieldId,
              fieldCode: m.fieldCode,
              fieldLabel: m.fieldLabel,
              unit: m.unit,
              valueText: m.valueText,
              valueNum: m.valueNum,
              sortOrder: m.sortOrder,
            })),
          )
          .run();
      }
    }

    tx.insert(orderStatusEvents)
      .values({
        orderId: created.id,
        fromStatus: null,
        toStatus: "placed",
        note: `Repeat of ${source.orderNo}`,
      })
      .run();

    return created.id;
  });

  revalidatePath("/");
  revalidatePath("/orders");
  revalidatePath(`/clients/${source.clientId}`);
  redirect(`/orders/${newId}`);
}

/* ── status ───────────────────────────────────────────────────────────── */

export async function setOrderStatus(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  const next = String(formData.get("status") ?? "");

  if (!Number.isFinite(orderId)) return { error: "Unknown order" };
  if (!ORDER_STATUSES.includes(next as OrderStatus)) {
    return { error: "Unknown status" };
  }

  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!order) return { error: "Unknown order" };
  if (order.status === next) return ok;

  db.transaction((tx) => {
    tx.update(orders)
      .set({ status: next as OrderStatus, updatedAt: new Date() })
      .where(eq(orders.id, orderId))
      .run();
    tx.insert(orderStatusEvents)
      .values({
        orderId,
        fromStatus: order.status,
        toStatus: next as OrderStatus,
        note: (formData.get("note") as string) || null,
      })
      .run();
  });

  revalidatePath("/");
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
  return ok;
}

/* ── order meta ───────────────────────────────────────────────────────── */

export async function updateOrderMeta(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const orderDate = String(formData.get("orderDate") ?? "").trim();
  const trialDate = String(formData.get("trialDate") ?? "").trim();
  const promisedDate = String(formData.get("promisedDate") ?? "").trim();
  const internalNotes = String(formData.get("internalNotes") ?? "").trim();
  const orderNo = String(formData.get("orderNo") ?? "").trim();

  if (!orderDate) return { error: "Order date is required" };

  /* Blank is not treated as "renumber this order" - an order that has been
     printed and handed over keeps the number on that paper. Clearing the box
     leaves the existing number alone. */
  if (orderNo === "") return { error: "Order number cannot be empty" };
  if (orderNo.length > 40) return { error: "Order number is too long" };
  if (orderNoTaken(orderNo, orderId)) {
    return { error: `Order number ${orderNo} is already used by another order.` };
  }

  db.update(orders)
    .set({
      orderNo,
      orderDate,
      trialDate: trialDate || null,
      promisedDate: promisedDate || null,
      internalNotes: internalNotes || null,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId))
    .run();

  touch(orderId);
  return ok;
}

/* ── items ────────────────────────────────────────────────────────────── */

export async function addOrderItem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  const garmentTypeId = Number(formData.get("garmentTypeId"));
  if (!Number.isFinite(orderId) || !Number.isFinite(garmentTypeId)) {
    return { error: "Pick a garment" };
  }

  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  const garment = db
    .select()
    .from(garmentTypes)
    .where(eq(garmentTypes.id, garmentTypeId))
    .get();
  if (!order || !garment) return { error: "Pick a garment" };

  const existing = db
    .select({ id: orderItems.id })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .all();

  db.transaction(() => {
    const item = db
      .insert(orderItems)
      .values({
        orderId,
        garmentTypeId: garment.id,
        garmentLabel: garment.name,
        quantity: 1,
        sortOrder: existing.length * 10,
        stitchingRatePaise: garment.defaultStitchingPaise,
        fabricRatePaise: 0,
      })
      .returning({ id: orderItems.id })
      .get();
    snapshotMeasurements(item.id, garment.id, order.clientId);
  });

  touch(orderId);
  return ok;
}

export async function updateOrderItem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const itemId = Number(formData.get("itemId"));
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(itemId) || !Number.isFinite(orderId)) {
    return { error: "Unknown item" };
  }

  const quantity = Math.max(1, Number(formData.get("quantity")) || 1);
  const stitching = parseRupeesToPaise(String(formData.get("stitchingRate") ?? ""));

  if (stitching === null && String(formData.get("stitchingRate") ?? "").trim() !== "") {
    return { error: "Rate must be a number" };
  }

  const fabricSource = String(formData.get("fabricSource") ?? "client");

  const tailorRaw = String(formData.get("tailorId") ?? "").trim();
  const tailorId = tailorRaw === "" ? null : Number(tailorRaw);
  if (tailorId !== null && !Number.isFinite(tailorId)) {
    return { error: "Unknown tailor" };
  }

  db.update(orderItems)
    .set({
      quantity,
      stitchingRatePaise: Math.max(0, stitching ?? 0),
      /* Deliberately not written: cloth money lives on the order, and 0006
         emptied this column. Leaving it out of the update means an old row
         cannot be quietly re-filled by a form that no longer shows it. */
      fabricSource: fabricSource === "shop" ? "shop" : "client",
      tailorId,
      fabricNotes: String(formData.get("fabricNotes") ?? "").trim() || null,
      itemNotes: String(formData.get("itemNotes") ?? "").trim() || null,
    })
    .where(eq(orderItems.id, itemId))
    .run();

  /* Measurement inputs arrive as m_<measurementRowId>. Each row is its own
     frozen snapshot line, so this edits the card for THIS garment only and
     never reaches back into the client's saved profile. */
  for (const [key, raw] of formData.entries()) {
    if (!key.startsWith("m_")) continue;
    const rowId = Number(key.slice(2));
    if (!Number.isFinite(rowId)) continue;
    const { text, num } = parseMeasurement(String(raw));
    db.update(orderItemMeasurements)
      .set({ valueText: text, valueNum: num })
      .where(eq(orderItemMeasurements.id, rowId))
      .run();
  }

  touch(orderId);
  return ok;
}

export async function removeOrderItem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const itemId = Number(formData.get("itemId"));
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(itemId) || !Number.isFinite(orderId)) {
    return { error: "Unknown item" };
  }
  db.delete(orderItems).where(eq(orderItems.id, itemId)).run();
  touch(orderId);
  return ok;
}

/**
 * Copy this garment's measurements back onto the client's profile as a new
 * dated set. Used when Arsu adjusts numbers at the table and wants the next
 * order to start from them. Creates a new set; it never overwrites an old one.
 */
export async function saveItemMeasurementsToClient(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const itemId = Number(formData.get("itemId"));
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(itemId) || !Number.isFinite(orderId)) {
    return { error: "Unknown item" };
  }

  const item = db.select().from(orderItems).where(eq(orderItems.id, itemId)).get();
  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!item || !order || !item.garmentTypeId) {
    return { error: "This garment type was removed, so it cannot be saved back" };
  }

  const rows = db
    .select()
    .from(orderItemMeasurements)
    .where(eq(orderItemMeasurements.orderItemId, itemId))
    .all()
    .filter((row) => row.fieldId !== null && row.valueText.trim() !== "");

  if (rows.length === 0) return { error: "Nothing to save — fill in some measurements first" };

  db.transaction((tx) => {
    const set = tx
      .insert(measurementSets)
      .values({
        clientId: order.clientId,
        garmentTypeId: item.garmentTypeId!,
        takenOn: today(),
        notes: `From order ${order.orderNo}`,
      })
      .returning({ id: measurementSets.id })
      .get();

    tx.insert(measurementValues)
      .values(
        rows.map((row) => ({
          setId: set.id,
          fieldId: row.fieldId!,
          valueText: row.valueText,
          valueNum: row.valueNum,
        })),
      )
      .run();
  });

  revalidatePath(`/clients/${order.clientId}`);
  touch(orderId);
  return ok;
}

/* ── billing ──────────────────────────────────────────────────────────── */

/**
 * One cloth amount for the whole job, as on his sheet: stitching 3,600 plus
 * Fabric 9,400 equals 13,000. The per-garment fabric rate still exists for
 * orders already written, but nothing asks for it.
 */
export async function updateFabric(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const raw = String(formData.get("fabric") ?? "").trim();
  const paise = raw === "" ? 0 : parseRupeesToPaise(raw);
  if (paise === null) return { error: "Fabric must be an amount, like 9400" };

  db.update(orders)
    .set({ fabricPaise: Math.max(0, paise), updatedAt: new Date() })
    .where(eq(orders.id, orderId))
    .run();

  touch(orderId);
  return ok;
}

export async function updateDiscount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const raw = String(formData.get("discount") ?? "").trim();
  const paise = raw === "" ? 0 : parseRupeesToPaise(raw);
  if (paise === null) return { error: "Discount must be a number" };

  db.update(orders)
    .set({ discountPaise: Math.max(0, paise), updatedAt: new Date() })
    .where(eq(orders.id, orderId))
    .run();

  touch(orderId);
  return ok;
}

export async function addCharge(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const label = String(formData.get("label") ?? "").trim();
  const paise = parseRupeesToPaise(String(formData.get("amount") ?? ""));
  if (!label) return { error: "Give the charge a name" };
  if (paise === null) return { error: "Amount must be a number" };

  const existing = db
    .select({ id: orderCharges.id })
    .from(orderCharges)
    .where(eq(orderCharges.orderId, orderId))
    .all();

  db.insert(orderCharges)
    .values({ orderId, label, amountPaise: paise, sortOrder: existing.length * 10 })
    .run();

  touch(orderId);
  return ok;
}

export async function removeCharge(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const chargeId = Number(formData.get("chargeId"));
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(chargeId) || !Number.isFinite(orderId)) {
    return { error: "Unknown charge" };
  }
  db.delete(orderCharges).where(eq(orderCharges.id, chargeId)).run();
  touch(orderId);
  return ok;
}

export async function addPayment(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const paise = parseRupeesToPaise(String(formData.get("amount") ?? ""));
  if (paise === null || paise === 0) return { error: "Enter an amount" };

  const method = String(formData.get("method") ?? "cash");
  const paidOn = String(formData.get("paidOn") ?? "").trim() || today();

  db.insert(payments)
    .values({
      orderId,
      amountPaise: paise,
      paidOn,
      method: (PAYMENT_METHODS as readonly string[]).includes(method)
        ? (method as (typeof PAYMENT_METHODS)[number])
        : "cash",
      note: String(formData.get("note") ?? "").trim() || null,
    })
    .run();

  touch(orderId);
  return ok;
}

export async function removePayment(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const paymentId = Number(formData.get("paymentId"));
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(paymentId) || !Number.isFinite(orderId)) {
    return { error: "Unknown payment" };
  }
  db.delete(payments).where(eq(payments.id, paymentId)).run();
  touch(orderId);
  return ok;
}

/**
 * Delete an order and everything hanging off it.
 *
 * The cascade in the schema takes the garments, their frozen measurement
 * snapshots, the payments, the charges and the status history with it. That
 * is the whole point of deleting an order - a half-deleted one, with payments
 * still counted in the day book against an order that no longer exists, would
 * be worse than keeping it.
 *
 * It is not reversible from inside the app. The nightly backup is the way
 * back, which is why the button says so before it does anything.
 */
export async function deleteOrder(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!order) return { error: "That order is already gone" };

  db.delete(orders).where(eq(orders.id, orderId)).run();

  revalidatePath("/");
  revalidatePath("/orders");
  revalidatePath("/daybook");
  revalidatePath("/reports");
  revalidatePath(`/clients/${order.clientId}`);
  redirect("/orders");
}

/**
 * Delete a client.
 *
 * Refuses while they have orders, and says how many. The database would
 * refuse anyway - orders.client_id is ON DELETE RESTRICT - but it refuses by
 * throwing a constraint error, which is not a sentence to put in front of
 * anybody.
 *
 * Deliberately NOT a cascade. An order carries what was charged and what was
 * paid; deleting a client should not quietly erase the record of money taken
 * from them. Delete the orders first, on purpose, one at a time, or keep the
 * client - which costs nothing and leaves the history intact.
 *
 * Their saved measurements DO go with them: those describe a person, and
 * there is no reason to keep a body on file for somebody who is not.
 */
export async function deleteClient(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = Number(formData.get("clientId"));
  if (!Number.isFinite(clientId)) return { error: "Unknown client" };

  const client = db.select().from(clients).where(eq(clients.id, clientId)).get();
  if (!client) return { error: "That client is already gone" };

  const theirOrders = db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.clientId, clientId))
    .all();

  if (theirOrders.length > 0) {
    return {
      error:
        `${client.name} still has ${theirOrders.length} order` +
        `${theirOrders.length === 1 ? "" : "s"}. Delete ${theirOrders.length === 1 ? "it" : "them"} first, ` +
        `or leave the client as they are - an old client costs nothing to keep.`,
    };
  }

  db.delete(clients).where(eq(clients.id, clientId)).run();

  revalidatePath("/");
  revalidatePath("/clients");
  redirect("/clients");
}

/* ── alterations ──────────────────────────────────────────────────────────
 *
 * A client brings in a garment that no longer fits. There is nothing to
 * measure - it is in his hand - nothing to cut, and the instruction is a
 * sentence: "take in the waist one inch". So this takes a fraction of what a
 * new order takes, and refuses to ask for the rest.
 *
 * It is still an order underneath (kind = 'alteration'), so it reaches the
 * day book, the reports, the bill and the balance by the same road as
 * everything else.
 */
export async function createAlteration(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  /* ── who ── */
  let clientId = Number(formData.get("clientId")) || 0;
  if (!clientId) {
    const newName = String(formData.get("newClientName") ?? "").trim();
    const newPhone = String(formData.get("newClientPhone") ?? "").trim();
    if (!newName) return { error: "Type the client's name" };
    if (!newPhone) return { error: `Add a phone number for ${newName}` };
    const created = db
      .insert(clients)
      .values({
        title: String(formData.get("newClientTitle") ?? "").trim() || null,
        name: newName,
        phone: newPhone,
      })
      .returning({ id: clients.id })
      .get();
    clientId = created.id;
  }

  /* ── what, and what to do to it ──
   *
   * Rows arrive in parallel arrays, blanks and all, because the form shows a
   * fixed handful of lines rather than making him press "add row". A line
   * counts only if it says what to do: a garment picked and then left blank
   * is somebody changing their mind, not an instruction. */
  const garmentIds = formData.getAll("altGarmentTypeId").map((v) => Number(v));
  const works = formData.getAll("altWork").map((v) => String(v).trim());
  const prices = formData.getAll("altPrice").map((v) => String(v).trim());

  const lines: { garmentTypeId: number | null; work: string; paise: number }[] = [];
  for (let i = 0; i < works.length; i++) {
    const work = works[i] ?? "";
    if (work === "") continue;
    const paise = parseRupeesToPaise(prices[i] ?? "");
    if (paise === null && (prices[i] ?? "") !== "") {
      return { error: `"${prices[i]}" is not an amount` };
    }
    const gid = garmentIds[i];
    lines.push({
      garmentTypeId: Number.isFinite(gid) && gid > 0 ? gid : null,
      work,
      paise: Math.max(0, paise ?? 0),
    });
  }

  if (lines.length === 0) {
    return { error: "Write what needs doing to at least one garment" };
  }

  const orderNo = String(formData.get("orderNo") ?? "").trim() || nextOrderNo();
  if (orderNoTaken(orderNo)) {
    return { error: `Number ${orderNo} is already used` };
  }

  const originalRaw = Number(formData.get("alterationOfId"));
  const alterationOfId =
    Number.isFinite(originalRaw) && originalRaw > 0 ? originalRaw : null;

  const promisedDate = String(formData.get("promisedDate") ?? "").trim() || null;

  const orderId = db.transaction((tx) => {
    const order = tx
      .insert(orders)
      .values({
        orderNo,
        clientId,
        orderDate: today(),
        promisedDate,
        kind: "alteration",
        alterationOfId,
        internalNotes: String(formData.get("internalNotes") ?? "").trim() || null,
      })
      .returning({ id: orders.id })
      .get();

    lines.forEach((line, index) => {
      /* The garment LABEL is the snapshot, as everywhere else. "Trousers" on
         a slip stays "Trousers" even if the type is renamed or retired. */
      const type = line.garmentTypeId
        ? tx
            .select()
            .from(garmentTypes)
            .where(eq(garmentTypes.id, line.garmentTypeId))
            .get()
        : undefined;

      tx.insert(orderItems)
        .values({
          orderId: order.id,
          garmentTypeId: type?.id ?? null,
          garmentLabel: type?.name ?? "Garment",
          quantity: 1,
          stitchingRatePaise: line.paise,
          fabricRatePaise: 0,
          /* His cloth, by definition - it is his garment. */
          fabricSource: "client",
          itemNotes: line.work,
          isAlteration: true,
          sortOrder: index * 10,
        })
        .run();
    });

    tx.insert(orderStatusEvents)
      .values({ orderId: order.id, toStatus: "placed" })
      .run();

    return order.id;
  });

  revalidatePath("/");
  revalidatePath("/orders");
  revalidatePath("/alterations");
  revalidatePath(`/clients/${clientId}`);
  redirect(`/orders/${orderId}`);
}

/**
 * Add a repair to an order that already exists.
 *
 * The case this is for: a client comes in to order a kurta AND hand over two
 * shirts to be taken in. One visit, one conversation, one payment - so one
 * bill. Putting the repairs in their own order would have split his money
 * across two balances and handed the client two pieces of paper.
 */
export async function addAlterationLine(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const orderId = Number(formData.get("orderId"));
  if (!Number.isFinite(orderId)) return { error: "Unknown order" };

  const work = String(formData.get("work") ?? "").trim();
  if (work === "") return { error: "Write what needs doing" };

  const priceRaw = String(formData.get("price") ?? "").trim();
  const paise = parseRupeesToPaise(priceRaw);
  if (paise === null && priceRaw !== "") {
    return { error: `"${priceRaw}" is not an amount` };
  }

  const garmentTypeId = Number(formData.get("garmentTypeId")) || 0;
  const type = garmentTypeId
    ? db.select().from(garmentTypes).where(eq(garmentTypes.id, garmentTypeId)).get()
    : undefined;

  const last = db
    .select({ sortOrder: orderItems.sortOrder })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(desc(orderItems.sortOrder))
    .get();

  db.insert(orderItems)
    .values({
      orderId,
      garmentTypeId: type?.id ?? null,
      garmentLabel: type?.name ?? "Garment",
      quantity: 1,
      stitchingRatePaise: Math.max(0, paise ?? 0),
      fabricRatePaise: 0,
      /* His own garment, by definition. */
      fabricSource: "client",
      itemNotes: work,
      isAlteration: true,
      sortOrder: (last?.sortOrder ?? 0) + 10,
    })
    .run();

  touch(orderId);
  revalidatePath("/alterations");
  return ok;
}
