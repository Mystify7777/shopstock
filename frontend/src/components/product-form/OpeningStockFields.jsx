import FormSection from './FormSection.jsx';
import TextField from './TextField.jsx';

/**
 * Opening stock for a NEW product (optional, create only). Entering a quantity creates
 * the product together with an ADD stock event; the cost and purchase date belong to that
 * event, not to the product. An existing product's stock is changed with Add stock and
 * Remove stock on its page, never here.
 *
 * @param {{ values: object, onChange: (field: string, value: any) => void, errors: Record<string, string> }} props
 */
export default function OpeningStockFields({ values, onChange, errors }) {
  const hasQuantity = values.openingQuantity.trim() !== '';
  const hasError = Boolean(errors.openingQuantity || errors.openingCost || errors.openingPurchaseDate);

  return (
    <FormSection title="Opening stock (optional)" state={hasQuantity ? 'Added' : 'Not added'} forceOpen={hasError}>
      <TextField
        id="opening-quantity"
        label="Quantity"
        value={values.openingQuantity}
        onChange={(value) => onChange('openingQuantity', value)}
        inputMode="decimal"
        help="Adds this much stock now. You can add more later."
        error={errors.openingQuantity}
      />
      <TextField
        id="opening-cost"
        label="Cost per unit (optional)"
        value={values.openingCost}
        onChange={(value) => onChange('openingCost', value)}
        inputMode="decimal"
        help="Recorded with this stock. Leave empty if you don't know it."
        error={errors.openingCost}
      />
      <TextField
        id="opening-purchase-date"
        label="Purchase date"
        type="date"
        value={values.openingPurchaseDate}
        onChange={(value) => onChange('openingPurchaseDate', value)}
        error={errors.openingPurchaseDate}
      />
    </FormSection>
  );
}
