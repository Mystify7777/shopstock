import { useEffect, useState } from 'react';

/**
 * An optional part of the product form that starts collapsed, so a basic product is just
 * a name and Save. A native <details>: it works without scripting and with a keyboard.
 * `forceOpen` opens it AND KEEPS IT OPEN while something inside has a problem, so an
 * error is never hidden behind a closed section: the summary cannot be used to close it
 * until the problem is fixed, and then it collapses like any other section again.
 *
 * (Setting `open={forceOpen || open}` alone is not enough: the browser toggles the `open`
 * attribute itself when the summary is clicked, and React does not re-apply a prop whose
 * value has not changed. So the click is stopped, and a toggle that gets through anyway,
 * from a script or a browser's own controls, is put back.)
 *
 * @param {{ title: string, state?: string, forceOpen?: boolean, children: import('react').ReactNode }} props
 *   state: a few plain words about what is inside ("Not set", "Set"), shown beside the
 *   title. Never an amount: an unlabelled figure in a heading is easy to misread.
 */
export default function FormSection({ title, state, forceOpen = false, children }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);

  function handleToggle(event) {
    const details = event.currentTarget;
    if (forceOpen && !details.open) {
      details.open = true; // put it back; the resulting toggle event is handled below
      return;
    }
    setOpen(details.open);
  }

  return (
    <details className="product-form__section" open={forceOpen || open} onToggle={handleToggle}>
      <summary
        onClick={(event) => {
          if (forceOpen) event.preventDefault();
        }}
      >
        <span className="product-form__section-title">{title}</span>
        {state && <span className="product-form__section-state">{state}</span>}
      </summary>
      <div className="product-form__section-body">{children}</div>
    </details>
  );
}
