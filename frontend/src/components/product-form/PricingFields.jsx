import FormSection from './FormSection.jsx';
import TextField from './TextField.jsx';
import { formatMoney, toPriceInputText } from '../../domain/shared/money.js';

const units = (count) => `${count} unit${count === 1 ? '' : 's'}`;

/**
 * What the form says about cost, in words that never present a guess as a fact. The
 * average is only ever "the average over the units with a recorded cost"; a latest cost
 * offered for the rest is called an estimate; and no cost at all says so.
 */
function CostLines({ view }) {
  if (view.coverage === 'complete') {
    return (
      <p>
        Average cost per unit: {formatMoney(view.averageCostPerUnit)} (all {units(view.totalUnits)}{' '}
        {view.totalUnits === 1 ? 'has' : 'have'} a recorded cost).
      </p>
    );
  }

  if (view.coverage === 'partial') {
    return (
      <>
        <p>Average recorded cost: {formatMoney(view.averageCostPerUnit)} per unit.</p>
        <p>
          Cost coverage: {view.knownUnits} of {units(view.totalUnits)}.
        </p>
        <p>
          The other {units(view.unitsWithoutCost)} {view.unitsWithoutCost === 1 ? 'has' : 'have'} no cost recorded; the
          latest cost, {formatMoney(view.estimateCostPerUnit)}, is only an estimate for {view.unitsWithoutCost === 1 ? 'it' : 'them'}.
        </p>
        <p>
          The suggestion below uses the recorded-cost average, not an estimate for all {units(view.totalUnits)}.
        </p>
      </>
    );
  }

  return <p>No cost recorded yet, so there is no average cost and no suggested price.</p>;
}

/**
 * Selling price and target margin (optional), with the cost lines and a suggested price.
 * The selling price is the user's. Typing a margin never changes it, and neither does the
 * suggestion: it is applied only when "Use" is pressed.
 *
 * @param {object} props
 * @param {object} props.values
 * @param {(field: string, value: any) => void} props.onChange
 * @param {Record<string, string>} props.errors
 * @param {ReturnType<import('../../domain/product/productFormModel.js').computePricingView>} props.view
 * @param {'loading'|'error'|'ready'} props.costState  Whether the cost lines can be shown yet.
 * @param {() => void} [props.onRetryCost]
 */
export default function PricingFields({ values, onChange, errors, view, costState, onRetryCost }) {
  const isSet = values.sellingPrice.trim() !== '' || values.marginOverride.trim() !== '';
  const hasError = Boolean(errors.sellingPrice || errors.marginOverride);
  const marginText = values.marginOverride.trim();

  return (
    <FormSection title="Pricing (optional)" state={isSet ? 'Set' : 'Not set'} forceOpen={hasError}>
      {costState === 'loading' && (
        <p role="status" className="product-form__help">
          Loading cost details…
        </p>
      )}

      {costState === 'error' && (
        <div role="alert" className="notice notice--danger">
          <p>We couldn&rsquo;t load the cost details, so there is no suggested price right now.</p>
          {onRetryCost && (
            <button type="button" className="quiet-action" onClick={onRetryCost}>
              Try again
            </button>
          )}
        </div>
      )}

      {costState === 'ready' && (
        <div className="product-form__cost" data-testid="cost-lines">
          <CostLines view={view} />
        </div>
      )}

      <TextField
        id="product-selling-price"
        label="Selling price (optional)"
        value={values.sellingPrice}
        onChange={(value) => onChange('sellingPrice', value)}
        inputMode="decimal"
        help="You set this. Nothing changes it automatically."
        error={errors.sellingPrice}
      />
      <TextField
        id="product-margin"
        label="Target margin % (optional)"
        value={values.marginOverride}
        onChange={(value) => onChange('marginOverride', value)}
        inputMode="decimal"
        help="Used only to suggest a price. It never changes your selling price by itself."
        error={errors.marginOverride}
      />

      {costState === 'ready' && view.currentMargin !== null && (
        <p className="product-form__figure">
          Current margin: {view.currentMargin.toFixed(1)}%, from your selling price and the{' '}
          {view.coverage === 'complete' ? 'average cost' : 'recorded-cost average'}.
        </p>
      )}

      {costState === 'ready' && view.suggestedPrice !== null && (
        <div className="product-form__figure">
          <p>
            Suggested price: {formatMoney(view.suggestedPrice)}, at your target margin of {marginText}%.
          </p>
          <button
            type="button"
            className="quiet-action"
            onClick={() => onChange('sellingPrice', toPriceInputText(view.suggestedPrice))}
          >
            Use {formatMoney(view.suggestedPrice)}
          </button>
        </div>
      )}
    </FormSection>
  );
}
