import FormSection from './FormSection.jsx';
import TextField from './TextField.jsx';
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../../../../shared/constants.js';

/**
 * The low-stock alert for this product (optional): the shop's default unless the product
 * has its own number, and an explicit switch to turn warnings off for it. The switch does
 * not depend on the number: both can be set, and each is saved as entered.
 *
 * @param {{ values: object, onChange: (field: string, value: any) => void, errors: Record<string, string> }} props
 */
export default function LowStockFields({ values, onChange, errors }) {
  const state = values.lowStockDisabled ? 'Off' : values.lowStockThreshold.trim() !== '' ? 'Custom' : 'Default';

  return (
    <FormSection title="Low-stock alert (optional)" state={state} forceOpen={Boolean(errors.lowStockThreshold)}>
      <TextField
        id="product-low-stock"
        label="Warn me when stock reaches"
        value={values.lowStockThreshold}
        onChange={(value) => onChange('lowStockThreshold', value)}
        inputMode="decimal"
        help={`Leave empty to use the shop default (${DEFAULT_LOW_STOCK_THRESHOLD}).`}
        error={errors.lowStockThreshold}
      />
      <label className="product-form__check" htmlFor="product-low-stock-off">
        <input
          id="product-low-stock-off"
          type="checkbox"
          checked={values.lowStockDisabled}
          onChange={(event) => onChange('lowStockDisabled', event.target.checked)}
        />
        Don&rsquo;t warn me about this product
      </label>
    </FormSection>
  );
}
