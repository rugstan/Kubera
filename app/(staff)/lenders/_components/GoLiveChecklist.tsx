// The go-live checklist on a lender page (server component, read only). Each
// unmet item links to the section of the page that fixes it.

import { Section } from "@/app/(staff)/deals/ui";
import type { GoLiveItem } from "@/lib/deals/lender-hub";

export function GoLiveChecklist({ items, matching }: { items: GoLiveItem[]; matching: boolean }) {
  const open = items.filter((i) => !i.met).length;
  return (
    <Section
      description={open ? `${open} of ${items.length} still to do before Corin sends this lender deals.` : "Ready: Corin can send this lender deals that fit its approved credit boxes."}
      id="go-live"
      title="Go-live checklist"
    >
      <ul className="grid gap-2 text-sm">
        {items.map((i) => (
          <li className="flex items-start gap-2" key={i.key}>
            <span aria-hidden="true" className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${i.met ? "bg-success-surface text-success" : "bg-warning-surface text-warning"}`}>
              {i.met ? "✓" : "!"}
            </span>
            <span className="min-w-0 break-words">
              <span className="sr-only">{i.met ? "Done: " : "To do: "}</span>
              <span className={i.met ? "text-ink" : "font-medium text-ink"}>{i.label}</span>
              {!i.met && i.detail ? <span className="text-titanium"> — {i.detail}</span> : null}
              {!i.met && (i.key !== "box" || matching) ? (
                <>
                  {" "}
                  <a className="text-accent underline" href={i.href}>
                    Fix<span className="sr-only"> {i.label.toLowerCase()}</span>
                  </a>
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
