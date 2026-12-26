"use client";

import { useActionState } from "react";
import { refreshRefundStatusAction, type RefundActionState } from "./actions";

const initialState: RefundActionState = {};

/** Asks Mollie for the current status of open refunds. */
export function RefundStatusRefresh({ orderId }: { orderId: string }) {
  const [state, formAction, isPending] = useActionState(refreshRefundStatusAction, initialState);

  return (
    <form action={formAction} className="flex flex-col gap-2">
      <input type="hidden" name="orderId" value={orderId} />
      <button
        type="submit"
        disabled={isPending}
        className="w-fit rounded-md border border-neutral-300 px-4 py-2 font-medium text-foreground hover:bg-surface-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700 disabled:opacity-60"
      >
        {isPending ? "Wird geprüft…" : "Status der Rückerstattung prüfen"}
      </button>
      {state.error ? (
        <p role="alert" className="text-sm text-danger-foreground">
          {state.error}
        </p>
      ) : null}
      {state.success ? (
        <p role="status" className="text-sm text-success-600">
          {state.success}
        </p>
      ) : null}
    </form>
  );
}
