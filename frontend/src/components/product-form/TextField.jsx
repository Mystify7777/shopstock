/**
 * One labelled text control for the product form: a single-line input or a textarea,
 * with optional help text and an optional inline error. The error is tied to the control
 * (aria-invalid, and aria-describedby pointing at the help and error text), so a screen
 * reader reads it with the field. The ids are derived from `id`: `${id}-help` and
 * `${id}-error`.
 *
 * Numbers are typed as text (inputMode "decimal"), not type="number": number boxes
 * reshuffle their value on scroll and disagree about decimal separators between browsers,
 * and the form model parses and validates what was typed.
 */
export default function TextField({
  id,
  label,
  value,
  onChange,
  help,
  error,
  multiline = false,
  type = 'text',
  inputMode,
  ...rest
}) {
  const helpId = help ? `${id}-help` : null;
  const errorId = error ? `${id}-error` : null;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  const Control = multiline ? 'textarea' : 'input';
  const typeProps = multiline ? {} : { type, inputMode, autoComplete: 'off' };

  return (
    <div className="product-form__field">
      <label htmlFor={id}>{label}</label>
      <Control
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...typeProps}
        {...rest}
      />
      {help && (
        <p id={helpId} className="product-form__help">
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className="product-form__error">
          {error}
        </p>
      )}
    </div>
  );
}
