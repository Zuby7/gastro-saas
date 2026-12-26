"use client";

import { usePreservedFormAction } from "@/lib/forms/use-preserved-form-action";
import { useActionState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { ArchiveButton } from "./archive-button";
import {
  archiveCategoryAction,
  moveCategoryAction,
  renameCategoryAction,
  type MenuActionState,
} from "./actions";

const initialState: MenuActionState = {};

export function CategoryRow({ id, name }: { id: string; name: string }) {
  const [renameState, renameFormAction, renamePending] = usePreservedFormAction(
    renameCategoryAction,
    initialState,
    { resetOnSuccess: false },
  );
  const [moveState, moveFormAction] = useActionState(moveCategoryAction, initialState);
  const [archiveState, archiveFormAction] = useActionState(archiveCategoryAction, initialState);

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-neutral-200 bg-surface-secondary p-2">
      <form {...renameFormAction} className="flex flex-wrap items-center gap-2">
        <input type="hidden" name="categoryId" value={id} />
        <label htmlFor={`category-name-${id}`} className="sr-only">
          Kategoriename
        </label>
        <input
          id={`category-name-${id}`}
          name="name"
          defaultValue={name}
          className="min-h-10 flex-auto rounded-md border border-neutral-300 px-2 py-1 text-foreground"
        />
        <button
          type="submit"
          disabled={renamePending}
          className="min-h-10 rounded-md border border-neutral-300 px-2 py-1 text-sm font-medium text-foreground"
        >
          Umbenennen
        </button>
      </form>

      <form action={moveFormAction}>
        <input type="hidden" name="categoryId" value={id} />
        <input type="hidden" name="direction" value="up" />
        <button
          type="submit"
          aria-label={`${name} nach oben verschieben`}
          title="Nach oben verschieben"
          className="grid size-11 place-items-center rounded-md border border-neutral-300 text-foreground"
        >
          <ArrowUp size={17} aria-hidden="true" />
        </button>
      </form>
      <form action={moveFormAction}>
        <input type="hidden" name="categoryId" value={id} />
        <input type="hidden" name="direction" value="down" />
        <button
          type="submit"
          aria-label={`${name} nach unten verschieben`}
          title="Nach unten verschieben"
          className="grid size-11 place-items-center rounded-md border border-neutral-300 text-foreground"
        >
          <ArrowDown size={17} aria-hidden="true" />
        </button>
      </form>

      <form action={archiveFormAction}>
        <input type="hidden" name="categoryId" value={id} />
        <ArchiveButton itemLabel={name} />
      </form>

      {renameState.error ? (
        <span role="alert" className="w-full text-sm text-danger-foreground">
          {renameState.error}
        </span>
      ) : null}
      {moveState.error ? (
        <span role="alert" className="w-full text-sm text-danger-foreground">
          {moveState.error}
        </span>
      ) : null}
      {archiveState.error ? (
        <span role="alert" className="w-full text-sm text-danger-foreground">
          {archiveState.error}
        </span>
      ) : null}
    </div>
  );
}
