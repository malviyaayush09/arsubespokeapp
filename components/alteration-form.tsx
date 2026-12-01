"use client";

import { useActionState, useMemo, useState } from "react";
import { createAlteration, type ActionState } from "@/app/actions/orders";
import { CLIENT_TITLES } from "@/lib/format";
import { SubmitButton } from "@/components/forms";
import { FormError } from "@/components/ui";

export type AlterationPerson = {
  id: number;
  name: string;
  phone: string;
  /** Their past orders, so "was this ours?" is one tap and not a search. */
  pastOrders: { id: number; orderNo: string; orderDate: string; garments: string }[];
};

/* Three lines, not an "add row" button. Almost every alteration is one
   garment and none of them is five; a fixed handful is less to explain than a
   thing that grows. Blank lines are ignored. */
const LINES = 3;

/**
 * Taking in an alteration.
 *
 * Deliberately shorter than a new order, because the job is only: whose is
 * it, what needs doing, how much, when can he collect. There is nothing to
 * measure - the garment is on the counter - and nothing to cut.
 */
export function AlterationForm({
  people,
  garments,
  today,
  suggestedOrderNo,
}: {
  people: AlterationPerson[];
  garments: { id: number; name: string; categoryLabel: string }[];
  today: string;
  suggestedOrderNo: string;
}) {
  const [state, formAction] = useActionState<ActionState, FormData>(
    createAlteration,
    {},
  );

  const [search, setSearch] = useState("");
  const [clientId, setClientId] = useState<number | null>(null);

  const chosen = people.find((p) => p.id === clientId) ?? null;

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q === "") return [];
    const digits = q.replace(/\D/g, "");
    return people
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (digits !== "" && p.phone.replace(/\D/g, "").includes(digits)),
      )
      .slice(0, 8);
  }, [people, search]);

  const grouped = garments.reduce<Record<string, typeof garments>>((acc, g) => {
    (acc[g.categoryLabel] ??= []).push(g);
    return acc;
  }, {});

  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="clientId" value={clientId ?? 0} />
      <FormError message={state.error} />

      {/* 1. whose */}
      <div className="card p-5">
        <h2 className="font-serif text-lg">1. Whose is it</h2>

        {chosen ? (
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <div className="font-medium">{chosen.name}</div>
                <div className="text-sm text-muted">{chosen.phone}</div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setClientId(null);
                  setSearch("");
                }}
                className="btn-secondary btn-sm"
              >
                Change
              </button>
            </div>

            {/* Whether the shop made it is what decides whether he charges,
                so it is asked here rather than left to memory. */}
            {chosen.pastOrders.length > 0 ? (
              <label className="block sm:max-w-md">
                <span className="label">Was this our work?</span>
                <select className="field" name="alterationOfId" defaultValue="">
                  <option value="">Not ours, or not sure</option>
                  {chosen.pastOrders.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.orderNo} &middot; {o.orderDate} &middot; {o.garments}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ) : (
          <>
            <label className="mt-3 block">
              <span className="label">Name or phone number</span>
              <input
                className="field"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Start typing&hellip;"
                autoComplete="off"
              />
            </label>

            {matches.length > 0 ? (
              <div className="mt-2 space-y-1">
                {matches.map((person) => (
                  <button
                    key={person.id}
                    type="button"
                    onClick={() => setClientId(person.id)}
                    className="flex w-full items-baseline justify-between rounded-md border border-line bg-white px-3 py-2 text-left text-sm transition hover:border-gold hover:bg-gold-soft"
                  >
                    <span className="font-medium">{person.name}</span>
                    <span className="text-muted">{person.phone}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {search.trim() !== "" && matches.length === 0 ? (
              <div className="mt-3 rounded-md border border-gold/30 bg-gold-soft p-3">
                <p className="text-sm">Nobody by that name or number. Add them:</p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  <label className="block">
                    <span className="label">Title</span>
                    <select className="field" name="newClientTitle" defaultValue="">
                      {CLIENT_TITLES.map((t) => (
                        <option key={t} value={t}>
                          {t === "" ? "—" : t}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="label">Name</span>
                    <input
                      className="field"
                      name="newClientName"
                      defaultValue={search.trim()}
                      autoComplete="off"
                    />
                  </label>
                  <label className="block">
                    <span className="label">Phone</span>
                    <input
                      className="field tabular-nums"
                      name="newClientPhone"
                      inputMode="tel"
                      autoComplete="off"
                    />
                  </label>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 2. what needs doing */}
      <div className="card p-5">
        <h2 className="font-serif text-lg">2. What needs doing</h2>
        <p className="mt-1 text-sm text-muted">
          One line per garment. Write it the way you would say it &mdash; &ldquo;take
          in waist 1 inch&rdquo;, &ldquo;shorten sleeves&rdquo;.
        </p>

        <div className="mt-3 space-y-2">
          {Array.from({ length: LINES }).map((_, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[10rem_1fr_7rem]">
              <select className="field" name="altGarmentTypeId" defaultValue="">
                <option value="">Garment&hellip;</option>
                {Object.entries(grouped).map(([label, list]) => (
                  <optgroup key={label} label={label}>
                    {list.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <input
                className="field"
                name="altWork"
                placeholder={i === 0 ? "Take in waist 1 inch" : ""}
                autoComplete="off"
              />
              <input
                className="field tabular-nums"
                name="altPrice"
                inputMode="decimal"
                placeholder="Rs"
                autoComplete="off"
              />
            </div>
          ))}
        </div>

        <p className="mt-2 text-xs text-muted">
          Leave the amount blank for a free alteration &mdash; our own work,
          recently made. It still gets a slip and a collection date.
        </p>
      </div>

      {/* 3. when */}
      <div className="card p-5">
        <h2 className="mb-3 font-serif text-lg">3. When can he collect</h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <label className="block">
            <span className="label">Collect on</span>
            <input className="field" type="date" name="promisedDate" />
          </label>
          <label className="block">
            <span className="label">Slip number</span>
            <input
              className="field font-mono"
              name="orderNo"
              defaultValue={suggestedOrderNo}
              maxLength={40}
            />
          </label>
          <label className="block">
            <span className="label">Taken in</span>
            <input className="field" type="date" value={today} readOnly disabled />
          </label>
        </div>
        <label className="mt-4 block">
          <span className="label">Internal notes</span>
          <input
            className="field"
            name="internalNotes"
            placeholder="Shop-only. Never printed on the client's copy."
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton pendingLabel="Saving&hellip;">Take in alteration</SubmitButton>
        <span className="text-sm text-muted">
          Nothing to measure &mdash; the garment is here.
        </span>
      </div>
    </form>
  );
}
