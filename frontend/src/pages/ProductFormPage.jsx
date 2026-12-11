import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAppContext } from '../contexts/AppContext.jsx';
import { useAsyncResource } from '../hooks/useAsyncResource.js';
import NotFoundState from '../components/NotFoundState.jsx';
import ResourceView from '../components/ResourceView.jsx';
import TextField from '../components/product-form/TextField.jsx';
import ClassificationFields from '../components/product-form/ClassificationFields.jsx';
import OpeningStockFields from '../components/product-form/OpeningStockFields.jsx';
import PricingFields from '../components/product-form/PricingFields.jsx';
import LowStockFields from '../components/product-form/LowStockFields.jsx';
import {
  emptyFormValues,
  formValuesFromProduct,
  validateFormValues,
  buildCreateInput,
  buildEditPatch,
  messagesInFieldOrder,
  computePricingView,
  costSummaryFromOpeningStock,
  parseNumberInput
} from '../domain/product/productFormModel.js';

/**
 * Product create/edit form (Phase 7F, Issue #22; extended by #33A).
 *
 * The page is a UI adapter only. What the fields mean, how they are validated, what a
 * create or an edit sends and how the pricing lines are worked out all live in
 * domain/product/productFormModel.js; validation of the product itself stays in the
 * domain, change detection and ProductChangeEvents in productService, persistence and sync
 * in the repositories. What this file owns is what it hands to the services:
 *
 *   create  stockEventService.createProductWithOpeningStock({ fields, openingStock })
 *           one transaction: the product and, when a quantity was entered, its ADD stock
 *           event. No quantity ever goes in `fields`.
 *   edit    productService.applyProductEdit(product.id, patch), where `patch` holds ONLY
 *           the fields the user changed, applied to the product as stored at that moment.
 *           An empty patch is a no-op: nothing is written, no ProductChangeEvent is
 *           created, nothing is queued for sync. A field the user did not touch is never
 *           sent, so a device holding an older copy cannot overwrite another device's change.
 *
 * Name is trimmed on submit. For comparison, null / undefined / '' / whitespace-only names
 * are all "no name", so opening a photo-only product (name null) and saving untouched cannot
 * create a false null -> '' change.
 *
 * Problems are shown twice on purpose: a summary at the top (what is wrong, in one place)
 * and a message at each field (where to fix it, tied to the control for screen readers).
 */

const LIST_TYPES = ['category', 'unit', 'location', 'tag'];

/** The shop's four lists, archived records included (so a stored choice can always be named). */
async function loadLists(classificationService) {
  const entries = await Promise.all(
    LIST_TYPES.map(async (type) => [type, await classificationService.list(type, { includeArchived: true })])
  );
  return Object.fromEntries(entries);
}

function describedBy(...ids) {
  const present = ids.filter(Boolean);
  return present.length > 0 ? present.join(' ') : undefined;
}

export default function ProductFormPage() {
  const { id } = useParams();
  // key={id}: moving between two products must not reuse form state.
  return id ? <EditProduct key={id} id={id} /> : <ProductForm product={null} />;
}

/** Edit mode: load the product, then render the form from that snapshot. */
function EditProduct({ id }) {
  const { productService } = useAppContext();
  const resource = useAsyncResource(() => productService.getProduct(id), [productService, id]);

  return (
    <ResourceView
      resource={resource}
      loadingMessage="Loading product…"
      errorMessage="We couldn't load this product."
    >
      {(product) =>
        product ? (
          <ProductForm product={product} />
        ) : (
          <>
            <h1>Edit Product</h1>
            <NotFoundState message="Product not found." linkTo="/products" linkLabel="Back to Products" />
          </>
        )
      }
    </ResourceView>
  );
}

/**
 * @param {{ product: object|null }} props The loaded snapshot in edit
 *   mode, or null when creating.
 */
function ProductForm({ product }) {
  const { productService, stockEventService, classificationService } = useAppContext();
  const navigate = useNavigate();
  const isEdit = product !== null;

  const [values, setValues] = useState(() => (isEdit ? formValuesFromProduct(product) : emptyFormValues()));
  // Two kinds of problem. A field's own (fieldErrors) is tied to that field and goes away as
  // soon as the field is edited. One the service reported (serviceErrors) belongs to no single
  // field and stays until the next save. The summary at the top is DERIVED from both, so it
  // can never say something the fields no longer do.
  const [fieldErrors, setFieldErrors] = useState({});
  const [serviceErrors, setServiceErrors] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const lists = useAsyncResource(() => loadLists(classificationService), [classificationService]);
  // Edit only: what the product's stock history says about cost. A new product has none yet.
  const costResource = useAsyncResource(
    () => (isEdit ? stockEventService.getCostSummary(product.id) : Promise.resolve(null)),
    [stockEventService, isEdit, product?.id]
  );

  const cancelTo = isEdit ? `/products/${product.id}` : '/products';

  function setField(field, value) {
    setValues((current) => ({ ...current, [field]: value }));
    // Typing into a field that had a problem clears that field's message, here and in the
    // summary (which is derived from these), right away.
    setFieldErrors(({ [field]: _cleared, ...rest }) => rest);
  }

  // Pricing lines, worked out from what is typed and what is known about cost.
  const price = parseNumberInput(values.sellingPrice);
  const margin = parseNumberInput(values.marginOverride);
  let costSummary = null;
  let costState = 'ready';
  if (isEdit) {
    costState = costResource.status === 'success' ? 'ready' : costResource.status;
    costSummary = costResource.status === 'success' ? costResource.data : null;
  } else {
    const quantity = parseNumberInput(values.openingQuantity);
    const cost = parseNumberInput(values.openingCost);
    costSummary = costSummaryFromOpeningStock(quantity.valid ? quantity.value : null, cost.valid ? cost.value : null);
  }
  const pricingView = computePricingView({
    sellingPrice: price.valid ? price.value : null,
    marginOverride: margin.valid ? margin.value : null,
    costSummary
  });

  async function handleSubmit(event) {
    event.preventDefault();
    if (saving) return;

    setServiceErrors([]);
    setFieldErrors({});
    setSaveFailed(false);

    const check = validateFormValues(values, { mode: isEdit ? 'edit' : 'create', hasPhoto: Boolean(product?.photoRef) });
    if (check.messages.length > 0) {
      // Something to fix first: nothing is sent anywhere, and every entered value stays.
      setFieldErrors(check.errors);
      return;
    }

    let patch = null;
    if (isEdit) {
      patch = buildEditPatch(product, values);
      if (Object.keys(patch).length === 0) {
        // Nothing changed: no write, no change events, no sync.
        navigate(`/products/${product.id}`);
        return;
      }
    }

    setSaving(true);
    try {
      const result = isEdit
        ? await productService.applyProductEdit(product.id, patch)
        : await stockEventService.createProductWithOpeningStock(buildCreateInput(values));

      if (result.errors.length > 0) {
        // The domain refused it: expected and recoverable. Entered values stay.
        setServiceErrors(result.errors);
        setSaving(false);
        return;
      }

      navigate(`/products/${result.product.id}`);
    } catch (err) {
      // Unexpected failure (local write failed, or the product no longer exists). Shown as
      // a friendly message, never the raw exception text; the entered values stay as they are.
      console.error('Saving the product failed.', err);
      setSaveFailed(true);
      setSaving(false);
    }
  }

  const summary = [...new Set([...messagesInFieldOrder(fieldErrors), ...serviceErrors])];
  const hasErrors = summary.length > 0;

  return (
    <div className="product-form">
      <h1>{isEdit ? 'Edit Product' : 'Add Product'}</h1>
      <p className="product-form__context">
        {isEdit ? 'Change the details below, then save.' : 'Add a product to your stock.'}
      </p>

      <form onSubmit={handleSubmit} noValidate>
        {hasErrors && (
          <div role="alert" id="product-form-errors" className="notice notice--danger">
            <ul>
              {summary.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        )}

        {saveFailed && (
          <p role="alert" id="product-form-save-error" className="notice notice--danger">
            We couldn&rsquo;t save this product. Your changes are still here &mdash; please try again.
          </p>
        )}

        <div className="product-form__columns">
          <div className="product-form__column">
            <fieldset className="product-form__group">
              <legend>Product details</legend>
              <TextField
                id="product-name"
                label="Name"
                value={values.name}
                onChange={(value) => setField('name', value)}
                help="The name you’ll look for when searching."
                error={fieldErrors.name}
              />
              <TextField
                id="product-notes"
                label="Notes (optional)"
                value={values.notes}
                onChange={(value) => setField('notes', value)}
                help="Anything worth remembering about this product."
                multiline
              />
            </fieldset>

            <ClassificationFields values={values} onChange={setField} lists={lists} />
          </div>

          <div className="product-form__column">
            {!isEdit && <OpeningStockFields values={values} onChange={setField} errors={fieldErrors} />}
            <PricingFields
              values={values}
              onChange={setField}
              errors={fieldErrors}
              view={pricingView}
              costState={costState}
              onRetryCost={costResource.reload}
            />
            <LowStockFields values={values} onChange={setField} errors={fieldErrors} />
          </div>
        </div>

        <div className="product-form__actions">
          <button
            type="submit"
            className="primary-action"
            disabled={saving}
            aria-describedby={describedBy(saveFailed && 'product-form-save-error')}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          <Link to={cancelTo} className="product-form__cancel">
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
