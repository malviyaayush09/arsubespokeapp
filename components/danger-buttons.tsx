"use client";

import { useActionState } from "react";
import { deleteClient, deleteOrder, type ActionState } from "@/app/actions/orders";
import { SubmitButton } from "@/components/forms";
import { FormError } from "@/components/ui";

/* Deleting is the one thing in here that cannot be undone from inside the
 * app, so both buttons say exactly what will go before they do it, and both
 * sit apart from the work - at the bottom, quiet, never beside a button
 * somebody presses twenty times a day. */

export function DeleteOrderButton({
  orderId,
  orderNo,
  garments,
  paidPaise,
  /* A quiet text link in a list row, a red button at the foot of the order.
     Same action, same confirmation - the list is just not the place for
     something that looks like it wants pressing. */
  label = "Delete this order",
  className = "btn-danger btn-sm",
}: {
  orderId: number;
  orderNo: string;
  garments: number;
  /** Shown in the confirmation: money taken is the part worth hesitating over. */
  paidPaise: number;
  label?: string;
  className?: string;
}) {
  const [state, formAction] = useActionState<ActionState, FormData>(
    deleteOrder,
    {},
  );

  const parts = [
    `${garments} garment${garments === 1 ? "" : "s"}`,
    "its measurements",
  ];
  if (paidPaise > 0) {
    parts.push(`and the record of Rs ${(paidPaise / 100).toLocaleString("en-IN")} paid`);
  }

  return (
    <div>
      <FormError message={state.error} />
      <form action={formAction}>
        <input type="hidden" name="orderId" value={orderId} />
        <SubmitButton
          className={className}
          pendingLabel="Deleting…"
          confirm={`Delete order ${orderNo}? This removes ${parts.join(", ")}. It cannot be undone except from a backup.`}
        >
          {label}
        </SubmitButton>
      </form>
    </div>
  );
}

export function DeleteClientButton({
  clientId,
  name,
  orderCount,
}: {
  clientId: number;
  name: string;
  orderCount: number;
}) {
  const [state, formAction] = useActionState<ActionState, FormData>(
    deleteClient,
    {},
  );

  return (
    <div>
      <FormError message={state.error} />
      <form action={formAction}>
        <input type="hidden" name="clientId" value={clientId} />
        <SubmitButton
          className="btn-danger btn-sm"
          pendingLabel="Deleting…"
          confirm={
            orderCount > 0
              ? `${name} has ${orderCount} order${orderCount === 1 ? "" : "s"}. Those have to go first.`
              : `Delete ${name} and their saved measurements? It cannot be undone except from a backup.`
          }
        >
          Delete this client
        </SubmitButton>
      </form>
      {orderCount > 0 ? (
        <p className="mt-1 text-xs text-muted">
          Not while they have orders — delete those first, or leave them be.
        </p>
      ) : null}
    </div>
  );
}
