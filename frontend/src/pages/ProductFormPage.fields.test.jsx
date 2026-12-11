// The product form's fields beyond name and notes (#33A slice 4b): classification, opening
// stock, pricing and low-stock. Services are mocked at the AppContext boundary; the real
// service -> repository path for the same behaviour is in productFormModel.integration.test.js.

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom';
import ProductFormPage from './ProductFormPage.jsx';
import { AppProvider } from '../contexts/AppContext.jsx';

const NO_COST = { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 0, coverage: 'none' };
const LISTS = {
  category: [{ id: 'cat-1', name: 'Snacks', archived: false }, { id: 'cat-old', name: 'Old category', archived: true }],
  unit: [{ id: 'unit-1', name: 'Packet', archived: false }, { id: 'unit-2', name: 'Kg', archived: false }],
  location: [
    { id: 'loc-1', name: 'Shelf A2', archived: false },
    { id: 'loc-2', name: 'Back Room', archived: false },
    { id: 'loc-3', name: 'Counter', archived: false },
    { id: 'loc-old', name: 'Old shelf', archived: true }
  ],
  tag: [{ id: 'tag-1', name: 'popular', archived: false }, { id: 'tag-2', name: 'seasonal', archived: false }]
};

function makeService(overrides = {}) {
  return {
    listProducts: vi.fn(),
    getProduct: vi.fn(),
    createProductWithOpeningStock: vi.fn().mockResolvedValue({ product: { id: 'new-id' }, event: null, errors: [] }),
    applyProductEdit: vi.fn().mockResolvedValue({ product: { id: 'p1' }, errors: [] }),
    getCostSummary: vi.fn().mockResolvedValue(NO_COST),
    list: vi.fn((type) => Promise.resolve(LISTS[type])),
    ...overrides
  };
}

function DetailStub() {
  const { id } = useParams();
  return <div>Product detail: {id}</div>;
}

function renderAt(service, path) {
  return render(
    <AppProvider services={{ productService: service, stockEventService: service, classificationService: service }}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/products/new" element={<ProductFormPage />} />
          <Route path="/products/:id/edit" element={<ProductFormPage />} />
          <Route path="/products/:id" element={<DetailStub />} />
          <Route path="/products" element={<div>Product list</div>} />
        </Routes>
      </MemoryRouter>
    </AppProvider>
  );
}

async function renderCreate(service = makeService()) {
  renderAt(service, '/products/new');
  await screen.findByLabelText('Category (optional)'); // the lists have loaded
  return service;
}

const EXISTING = {
  id: 'p1', name: 'Parle-G', notes: 'Best seller', quantity: 24,
  categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1'], tagIds: ['tag-1'],
  sellingPrice: 10, marginOverride: 20, lowStockThreshold: 3, lowStockDisabled: false
};

async function renderEdit(product = EXISTING, overrides = {}) {
  const service = makeService({ getProduct: vi.fn().mockResolvedValue(product), ...overrides });
  renderAt(service, `/products/${product.id}/edit`);
  await screen.findByRole('heading', { name: 'Edit Product' });
  await screen.findByLabelText('Category (optional)');
  return service;
}

const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
const section = (title) => screen.getByText(title).closest('details');

describe('create: classification', () => {
  it('offers the shop\'s active categories and units, with None first, and no archived ones', async () => {
    await renderCreate();
    const category = screen.getByLabelText('Category (optional)');
    expect([...category.options].map((o) => o.textContent)).toEqual(['None', 'Snacks']);
    expect([...screen.getByLabelText('Unit (optional)').options].map((o) => o.textContent)).toEqual(['None', 'Packet', 'Kg']);
  });

  it('saves the chosen category, unit, locations and tags as ids', async () => {
    const service = await renderCreate();
    type('Name', 'Parle-G');
    type('Category (optional)', 'cat-1');
    type('Unit (optional)', 'unit-2');

    const locations = screen.getByRole('group', { name: 'Locations (optional)' });
    fireEvent.click(within(locations).getByText('+ Add location'));
    fireEvent.click(within(locations).getByLabelText('Shelf A2'));
    fireEvent.click(within(locations).getByLabelText('Back Room'));

    const tags = screen.getByRole('group', { name: 'Tags (optional)' });
    fireEvent.click(within(tags).getByLabelText('popular'));

    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalledTimes(1));
    expect(service.createProductWithOpeningStock.mock.calls[0][0].fields).toMatchObject({
      name: 'Parle-G', categoryId: 'cat-1', unitId: 'unit-2', locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-1']
    });
  });

  it('a selected location becomes a chip that can be removed, and goes back into the choices', async () => {
    const service = await renderCreate();
    type('Name', 'X');
    const locations = screen.getByRole('group', { name: 'Locations (optional)' });
    fireEvent.click(within(locations).getByLabelText('Counter'));
    expect(within(locations).getByRole('button', { name: 'Remove Counter' })).toBeInTheDocument();
    expect(within(locations).queryByLabelText('Counter')).not.toBeInTheDocument(); // no longer a choice

    fireEvent.click(within(locations).getByRole('button', { name: 'Remove Counter' }));
    expect(within(locations).queryByRole('button', { name: 'Remove Counter' })).not.toBeInTheDocument();
    expect(within(locations).getByLabelText('Counter')).toBeInTheDocument();

    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].fields.locationIds).toEqual([]);
  });

  it('archived records are not offered as choices', async () => {
    await renderCreate();
    const locations = screen.getByRole('group', { name: 'Locations (optional)' });
    expect(within(locations).queryByLabelText('Old shelf')).not.toBeInTheDocument();
  });

  it('says so when a list has nothing to choose from, and creating one is not offered here', async () => {
    await renderCreate(makeService({ list: vi.fn((t) => Promise.resolve(t === 'tag' ? [] : LISTS[t])) }));
    const tags = screen.getByRole('group', { name: 'Tags (optional)' });
    expect(within(tags).getByText('There are no tags to choose from yet.')).toBeInTheDocument();
    expect(within(tags).queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('shows a loading line, then the choices', async () => {
    renderAt(makeService(), '/products/new');
    expect(screen.getByRole('status')).toHaveTextContent('Loading your lists…');
    await screen.findByLabelText('Category (optional)');
    expect(screen.queryByText('Loading your lists…')).not.toBeInTheDocument();
  });

  it('when the lists cannot be loaded: a message with Try again, and the rest of the form still works', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db'));
    const service = makeService({ list });
    renderAt(service, '/products/new');
    expect(await screen.findByText(/couldn.t load your categories, units, locations and tags/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Category (optional)')).not.toBeInTheDocument();

    type('Name', 'Soap');
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalledTimes(1));
  });
});

describe('create: opening stock', () => {
  it('starts closed, says it is not added, and opens like any section', async () => {
    await renderCreate();
    const details = section('Opening stock (optional)');
    expect(details.open).toBe(false);
    expect(within(details).getByText('Not added')).toBeInTheDocument();
    fireEvent.click(within(details).getByText('Opening stock (optional)'));
    expect(details.open).toBe(true);
  });

  it('a name alone sends no opening stock', async () => {
    const service = await renderCreate();
    type('Name', 'Plain');
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].openingStock).toBeNull();
  });

  it('a quantity, cost and purchase date are sent as the opening stock, and the product has no quantity of its own', async () => {
    const service = await renderCreate();
    type('Name', 'Parle-G');
    type('Quantity', '24');
    type('Cost per unit (optional)', '8.50');
    type('Purchase date', '2026-12-01');
    expect(within(section('Opening stock (optional)')).getByText('Added')).toBeInTheDocument();
    save();

    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalledTimes(1));
    const input = service.createProductWithOpeningStock.mock.calls[0][0];
    expect(input.openingStock).toEqual({ quantity: 24, costPerUnit: 8.5, purchaseDate: '2026-12-01' });
    expect(Object.hasOwn(input.fields, 'quantity')).toBe(false);
    expect(await screen.findByText('Product detail: new-id')).toBeInTheDocument();
  });

  it('a quantity with no cost sends an unknown cost, not zero', async () => {
    const service = await renderCreate();
    type('Name', 'Salt');
    type('Quantity', '3');
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].openingStock.costPerUnit).toBeNull();
  });

  it('the purchase date starts as a date (today)', async () => {
    await renderCreate();
    expect(screen.getByLabelText('Purchase date').value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('a bad quantity is reported at the field, opens the section, and nothing is saved', async () => {
    const service = await renderCreate();
    type('Name', 'Parle-G');
    type('Quantity', '0');
    save();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Quantity must be greater than 0.');
    const quantity = screen.getByLabelText('Quantity');
    expect(quantity).toHaveAttribute('aria-invalid', 'true');
    expect(quantity.getAttribute('aria-describedby').split(' ')).toContain('opening-quantity-error');
    expect(section('Opening stock (optional)').open).toBe(true);
    expect(service.createProductWithOpeningStock).not.toHaveBeenCalled();
  });

  it('a cost with no quantity is an error, not a silently dropped value', async () => {
    const service = await renderCreate();
    type('Name', 'Parle-G');
    type('Cost per unit (optional)', '8.5');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the opening quantity, or clear the cost.');
    expect(service.createProductWithOpeningStock).not.toHaveBeenCalled();
  });

  it('a number too long to be a number is reported like any other non-number', async () => {
    await renderCreate();
    type('Name', 'X');
    type('Quantity', '9'.repeat(400));
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Quantity must be greater than 0.');
  });

  it('typing into a field that had a problem clears that field\'s message at once', async () => {
    await renderCreate();
    type('Name', 'X');
    type('Quantity', '0');
    save();
    await screen.findByRole('alert');
    expect(document.getElementById('opening-quantity-error')).not.toBeNull();
    type('Quantity', '5');
    expect(document.getElementById('opening-quantity-error')).toBeNull();
  });
});

describe('pricing', () => {
  it('starts closed and says it is not set; setting a price says so', async () => {
    await renderCreate();
    const details = section('Pricing (optional)');
    expect(details.open).toBe(false);
    expect(within(details).getByText('Not set')).toBeInTheDocument();
    type('Selling price (optional)', '10');
    expect(within(details).getByText('Set')).toBeInTheDocument();
  });

  it('create, with opening stock and cost: the cost line, current margin and a suggested price, and Use fills the price only when pressed', async () => {
    await renderCreate();
    type('Name', 'Parle-G');
    type('Quantity', '24');
    type('Cost per unit (optional)', '8.5');
    type('Selling price (optional)', '10');
    type('Target margin % (optional)', '20');

    const cost = screen.getByTestId('cost-lines');
    expect(cost).toHaveTextContent('Average cost per unit: ₹8.50 (all 24 units have a recorded cost).');
    expect(screen.getByText(/Current margin: 15\.0%, from your selling price and the average cost\./)).toBeInTheDocument();
    expect(screen.getByText('Suggested price: ₹10.63, at your target margin of 20%.')).toBeInTheDocument();

    // Typing a margin never touched the selling price.
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('10');

    fireEvent.click(screen.getByRole('button', { name: 'Use ₹10.63' }));
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('10.63');
  });

  it('with no cost entered it says so and offers no suggestion', async () => {
    await renderCreate();
    type('Selling price (optional)', '10');
    type('Target margin % (optional)', '20');
    expect(screen.getByTestId('cost-lines')).toHaveTextContent('No cost recorded yet, so there is no average cost and no suggested price.');
    expect(screen.queryByText(/Suggested price/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Current margin/)).not.toBeInTheDocument();
  });

  it('a quantity with no cost still says no cost is recorded', async () => {
    await renderCreate();
    type('Quantity', '5');
    expect(screen.getByTestId('cost-lines')).toHaveTextContent('No cost recorded yet');
  });

  it('the price and margin are saved as numbers (a negative margin is allowed)', async () => {
    const service = await renderCreate();
    type('Name', 'Loss leader');
    type('Selling price (optional)', '9.5');
    type('Target margin % (optional)', '-10');
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].fields).toMatchObject({ sellingPrice: 9.5, marginOverride: -10 });
  });

  it.each([
    ['Selling price (optional)', 'abc', 'Selling price must be a number.'],
    ['Selling price (optional)', '-5', 'Selling price cannot be negative.'],
    ['Selling price (optional)', '9'.repeat(400), 'Selling price must be a number.'],
    ['Target margin % (optional)', 'x', 'Margin must be a number.'],
    ['Target margin % (optional)', '100', 'Margin must be below 100%.'],
    ['Target margin % (optional)', '150', 'Margin must be below 100%.']
  ])('%s = %s is refused with "%s", at the field, and nothing is saved', async (label, value, message) => {
    const service = await renderCreate();
    type('Name', 'X');
    type(label, value);
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    const input = screen.getByLabelText(label);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(section('Pricing (optional)').open).toBe(true);
    expect(service.createProductWithOpeningStock).not.toHaveBeenCalled();
  });
});

describe('low-stock alert', () => {
  it('starts closed with the default state, and the help text names the shop default once', async () => {
    await renderCreate();
    const details = section('Low-stock alert (optional)');
    expect(details.open).toBe(false);
    expect(within(details).getByText('Default')).toBeInTheDocument();
    expect(screen.getAllByText(/shop default \(5\)/i)).toHaveLength(1);
    expect(screen.getByText('Leave empty to use the shop default (5).')).toBeInTheDocument();
  });

  it('an override and the switch-off are independent: both are saved as entered', async () => {
    const service = await renderCreate();
    type('Name', 'Dettol');
    type('Warn me when stock reaches', '10');
    fireEvent.click(screen.getByLabelText('Don’t warn me about this product'));
    expect(screen.getByLabelText('Warn me when stock reaches')).toBeEnabled(); // not disabled by the switch
    expect(within(section('Low-stock alert (optional)')).getByText('Off')).toBeInTheDocument();
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].fields).toMatchObject({ lowStockThreshold: 10, lowStockDisabled: true });
  });

  it('an override alone is "Custom"; nothing set is saved as no override', async () => {
    const service = await renderCreate();
    type('Name', 'A');
    type('Warn me when stock reaches', '8');
    expect(within(section('Low-stock alert (optional)')).getByText('Custom')).toBeInTheDocument();
    type('Warn me when stock reaches', '');
    save();
    await waitFor(() => expect(service.createProductWithOpeningStock).toHaveBeenCalled());
    expect(service.createProductWithOpeningStock.mock.calls[0][0].fields).toMatchObject({ lowStockThreshold: null, lowStockDisabled: false });
  });

  it('a bad threshold is refused at the field and opens the section', async () => {
    await renderCreate();
    type('Name', 'A');
    type('Warn me when stock reaches', '-2');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Low-stock threshold cannot be negative.');
    expect(section('Low-stock alert (optional)').open).toBe(true);
  });
});

describe('edit', () => {
  it('shows every stored value, and has no opening stock section', async () => {
    await renderEdit();
    expect(screen.getByLabelText('Name')).toHaveValue('Parle-G');
    expect(screen.getByLabelText('Category (optional)')).toHaveValue('cat-1');
    expect(screen.getByLabelText('Unit (optional)')).toHaveValue('unit-1');
    expect(screen.getByRole('button', { name: 'Remove Shelf A2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove popular' })).toBeInTheDocument();
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('10');
    expect(screen.getByLabelText('Target margin % (optional)')).toHaveValue('20');
    expect(screen.getByLabelText('Warn me when stock reaches')).toHaveValue('3');
    expect(screen.queryByText('Opening stock (optional)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Quantity')).not.toBeInTheDocument();
  });

  it('opening and saving without a change writes nothing and goes to the detail page', async () => {
    const service = await renderEdit();
    save();
    expect(await screen.findByText('Product detail: p1')).toBeInTheDocument();
    expect(service.applyProductEdit).not.toHaveBeenCalled();
  });

  it('changing one untracked field sends only that field, by product id', async () => {
    const service = await renderEdit();
    type('Unit (optional)', 'unit-2');
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledTimes(1));
    expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { unitId: 'unit-2' });
  });

  it('changing several things sends exactly those, and nothing the user did not touch', async () => {
    const service = await renderEdit();
    type('Selling price (optional)', '12');
    fireEvent.click(screen.getByRole('button', { name: 'Remove popular' }));
    fireEvent.click(screen.getByLabelText('Don’t warn me about this product'));
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledTimes(1));
    expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { sellingPrice: 12, tagIds: [], lowStockDisabled: true });
  });

  it('clearing the price, the margin, the threshold and the category sends nulls', async () => {
    const service = await renderEdit();
    type('Selling price (optional)', '');
    type('Target margin % (optional)', '');
    type('Warn me when stock reaches', '');
    type('Category (optional)', '');
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledTimes(1));
    expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { sellingPrice: null, marginOverride: null, lowStockThreshold: null, categoryId: null });
  });

  it('a service refusal is shown in the summary and the entered values stay', async () => {
    const service = await renderEdit(EXISTING, { applyProductEdit: vi.fn().mockResolvedValue({ product: EXISTING, errors: ['Something is wrong.'] }) });
    type('Selling price (optional)', '12');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Something is wrong.');
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('12');
    expect(service.applyProductEdit).toHaveBeenCalledTimes(1);
  });
});

describe('edit: stored choices are never silently dropped', () => {
  const stored = { ...EXISTING, categoryId: 'cat-old', locationIds: ['loc-old', 'loc-gone'], tagIds: ['tag-gone'], unitId: 'unit-gone' };

  it('an archived category stays selected and is labelled archived; an archived location chip stays too', async () => {
    await renderEdit(stored);
    const category = screen.getByLabelText('Category (optional)');
    expect(category).toHaveValue('cat-old');
    expect(category.selectedOptions[0].textContent).toBe('Old category (archived)');
    expect(screen.getByRole('button', { name: 'Remove Old shelf (archived)' })).toBeInTheDocument();
  });

  it('an id with no record is shown as Removed, so it can be taken off on purpose', async () => {
    await renderEdit(stored);
    expect(screen.getByLabelText('Unit (optional)').selectedOptions[0].textContent).toBe('Removed unit');
    expect(screen.getByRole('button', { name: 'Remove Removed location' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Removed tag' })).toBeInTheDocument();
  });

  it('saving without touching them changes nothing', async () => {
    const service = await renderEdit(stored);
    save();
    expect(await screen.findByText('Product detail: p1')).toBeInTheDocument();
    expect(service.applyProductEdit).not.toHaveBeenCalled();
  });

  it('removing one on purpose sends the list without it, and keeps the others', async () => {
    const service = await renderEdit(stored);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Removed location' }));
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledTimes(1));
    expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { locationIds: ['loc-old'] });
  });

  it('an archived choice is not offered to others: choosing a different category replaces it', async () => {
    const service = await renderEdit(stored);
    type('Category (optional)', 'cat-1');
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledTimes(1));
    expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { categoryId: 'cat-1' });
  });
});

describe('edit: the cost lines come from the product\'s stock history', () => {
  const costOf = (over) => ({ latestCost: 55, averageKnownCost: 51.6666666667, knownCostQuantity: 30, totalQuantity: 35, coverage: 'partial', ...over });

  it('partial coverage: the average covers only costed units, the latest cost is an estimate, and the suggestion rests on the average', async () => {
    await renderEdit({ ...EXISTING, sellingPrice: 65, marginOverride: 20 }, { getCostSummary: vi.fn().mockResolvedValue(costOf()) });
    const cost = await screen.findByTestId('cost-lines');
    expect(cost).toHaveTextContent('Average recorded cost: ₹51.67 per unit.');
    expect(cost).toHaveTextContent('Cost coverage: 30 of 35 units.');
    expect(cost).toHaveTextContent('The other 5 units have no cost recorded; the latest cost, ₹55.00, is only an estimate for them.');
    expect(cost).toHaveTextContent('The suggestion below uses the recorded-cost average, not an estimate for all 35 units.');
    expect(screen.getByText(/Current margin: 20\.5%, from your selling price and the recorded-cost average\./)).toBeInTheDocument();
    expect(screen.getByText('Suggested price: ₹64.58, at your target margin of 20%.')).toBeInTheDocument();
  });

  it('complete coverage uses the plain average wording', async () => {
    await renderEdit(EXISTING, { getCostSummary: vi.fn().mockResolvedValue(costOf({ averageKnownCost: 8.5, latestCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' })) });
    expect(await screen.findByText('Average cost per unit: ₹8.50 (all 24 units have a recorded cost).')).toBeInTheDocument();
  });

  it('no cost on record says so and offers no suggestion', async () => {
    await renderEdit();
    expect(await screen.findByText('No cost recorded yet, so there is no average cost and no suggested price.')).toBeInTheDocument();
    expect(screen.queryByText(/Suggested price/)).not.toBeInTheDocument();
  });

  it('a malformed summary is treated as no cost information', async () => {
    await renderEdit(EXISTING, { getCostSummary: vi.fn().mockResolvedValue(costOf({ averageKnownCost: Infinity })) });
    expect(await screen.findByText(/No cost recorded yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Suggested price/)).not.toBeInTheDocument();
  });

  it('while the cost loads it says so; when it fails it says so with Try again, and the form still saves', async () => {
    const getCostSummary = vi.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce(costOf({ averageKnownCost: 8.5, latestCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' }));
    const service = await renderEdit(EXISTING, { getCostSummary });
    expect(await screen.findByText(/couldn.t load the cost details/i)).toBeInTheDocument();
    expect(screen.queryByTestId('cost-lines')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Average cost per unit: ₹8.50 (all 24 units have a recorded cost).')).toBeInTheDocument();

    type('Selling price (optional)', '11');
    save();
    await waitFor(() => expect(service.applyProductEdit).toHaveBeenCalledWith('p1', { sellingPrice: 11 }));
  });

  it('the cost summary is asked for the product being edited', async () => {
    const service = await renderEdit();
    expect(service.getCostSummary).toHaveBeenCalledWith('p1');
  });

  it('Use fills the selling price with the suggestion, and only then', async () => {
    await renderEdit({ ...EXISTING, sellingPrice: null, marginOverride: 20 }, { getCostSummary: vi.fn().mockResolvedValue(costOf({ averageKnownCost: 8.5, latestCost: 8.5, knownCostQuantity: 24, totalQuantity: 24, coverage: 'complete' })) });
    const use = await screen.findByRole('button', { name: 'Use ₹10.63' });
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('');
    fireEvent.click(use);
    expect(screen.getByLabelText('Selling price (optional)')).toHaveValue('10.63');
  });
});

describe('a section with a problem stays open until the problem is fixed', () => {
  // [section title, a bad entry, the field it goes in, a good value]
  const cases = [
    ['Opening stock (optional)', 'Quantity', '0', '5'],
    ['Pricing (optional)', 'Selling price (optional)', 'abc', '10'],
    ['Low-stock alert (optional)', 'Warn me when stock reaches', '-2', '4']
  ];

  it.each(cases)('%s: it opens on the problem, cannot be collapsed while the problem remains, and collapses normally once fixed', async (title, label, bad, good) => {
    await renderCreate();
    type('Name', 'Parle-G');
    type(label, bad);
    save();
    await screen.findByRole('alert');

    const details = section(title);
    expect(details.open).toBe(true); // opened by the problem

    // Clicking the summary does not close it while the problem is still there.
    fireEvent.click(within(details).getByText(title));
    expect(details.open).toBe(true);
    fireEvent.click(within(details).getByText(title));
    expect(details.open).toBe(true);

    // Neither does a toggle that gets past the click, from a script or the browser's own controls.
    details.open = false;
    fireEvent(details, new Event('toggle'));
    expect(details.open).toBe(true);

    // Fix the value: the section can be collapsed, and opened again, like any other.
    type(label, good);
    fireEvent.click(within(details).getByText(title));
    expect(details.open).toBe(false);
    fireEvent.click(within(details).getByText(title));
    expect(details.open).toBe(true);
  });

  it('a section with no problem is never held open', async () => {
    await renderCreate();
    type('Name', 'X');
    type('Quantity', '0');
    save();
    await screen.findByRole('alert');
    // The other two sections had nothing wrong, so they were not forced open and collapse freely.
    const pricing = section('Pricing (optional)');
    expect(pricing.open).toBe(false);
    fireEvent.click(within(pricing).getByText('Pricing (optional)'));
    expect(pricing.open).toBe(true);
    fireEvent.click(within(pricing).getByText('Pricing (optional)'));
    expect(pricing.open).toBe(false);
  });

  it('after the problem is fixed the section stays as the user left it: open, until they close it', async () => {
    await renderCreate();
    type('Name', 'X');
    type('Quantity', '0');
    save();
    await screen.findByRole('alert');
    const details = section('Opening stock (optional)');
    type('Quantity', '5');
    expect(details.open).toBe(true);
  });
});

describe('the summary at the top stays in step with the fields', () => {
  const summaryItems = () => {
    const alert = screen.queryByRole('alert');
    return alert ? within(alert).queryAllByRole('listitem').map((li) => li.textContent) : [];
  };

  it('correcting a field removes its message from the summary as well as from the field', async () => {
    await renderCreate();
    type('Selling price (optional)', 'abc'); // and the name is missing
    save();
    await screen.findByRole('alert');
    expect(summaryItems()).toEqual(['Product needs a name or photo.', 'Selling price must be a number.']);
    expect(screen.getByLabelText('Selling price (optional)')).toHaveAttribute('aria-invalid', 'true');

    type('Selling price (optional)', '10');

    expect(summaryItems()).toEqual(['Product needs a name or photo.']); // the price message is gone
    expect(document.getElementById('product-selling-price-error')).toBeNull();
    expect(screen.getByLabelText('Selling price (optional)')).not.toHaveAttribute('aria-invalid');
    // The name is still wrong, in the summary and at its own field.
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('product-name-error')).not.toBeNull();
  });

  it('the summary goes away when the last field problem is corrected', async () => {
    await renderCreate();
    save();
    await screen.findByRole('alert');
    type('Name', 'Parle-G');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).not.toHaveAttribute('aria-invalid');
  });

  it('editing a field that has no problem leaves the summary alone', async () => {
    await renderCreate();
    save();
    await screen.findByRole('alert');
    type('Notes (optional)', 'something');
    type('Selling price (optional)', '10');
    expect(summaryItems()).toEqual(['Product needs a name or photo.']);
  });

  it('the summary and the fields agree at every step, in field order', async () => {
    await renderCreate();
    type('Selling price (optional)', '-1');
    type('Target margin % (optional)', '150');
    save();
    await screen.findByRole('alert');
    expect(summaryItems()).toEqual(['Product needs a name or photo.', 'Selling price cannot be negative.', 'Margin must be below 100%.']);

    type('Target margin % (optional)', '20');
    expect(summaryItems()).toEqual(['Product needs a name or photo.', 'Selling price cannot be negative.']);
    type('Name', 'X');
    expect(summaryItems()).toEqual(['Selling price cannot be negative.']);
    type('Selling price (optional)', '10');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a problem the service reported belongs to no field: it stays while the user types, and is replaced on the next save', async () => {
    const createProductWithOpeningStock = vi.fn()
      .mockResolvedValueOnce({ product: null, event: null, errors: ['The service says no.'] })
      .mockResolvedValueOnce({ product: { id: 'new-id' }, event: null, errors: [] });
    await renderCreate(makeService({ createProductWithOpeningStock }));
    type('Name', 'Soap');
    save();
    await screen.findByRole('alert');
    expect(summaryItems()).toEqual(['The service says no.']);

    type('Name', 'Soap 2');
    type('Notes (optional)', 'x');
    expect(summaryItems()).toEqual(['The service says no.']); // still true until it is tried again

    save();
    expect(await screen.findByText('Product detail: new-id')).toBeInTheDocument();
  });

  it('a new save replaces the service\'s earlier problem: the form checks first, so a field problem and a service problem never show together', async () => {
    const createProductWithOpeningStock = vi.fn().mockResolvedValue({ product: null, event: null, errors: ['The service says no.'] });
    await renderCreate(makeService({ createProductWithOpeningStock }));
    type('Name', 'Soap');
    save();
    await screen.findByText('The service says no.');

    type('Selling price (optional)', 'abc');
    save();
    await waitFor(() => expect(summaryItems()).toEqual(['Selling price must be a number.']));
    expect(screen.queryByText('The service says no.')).not.toBeInTheDocument();
    expect(createProductWithOpeningStock).toHaveBeenCalledTimes(1); // the refused save was never sent
  });

  it('on edit as well: correcting a field clears its message from the summary', async () => {
    await renderEdit();
    type('Selling price (optional)', 'abc');
    type('Target margin % (optional)', '150');
    save();
    await screen.findByRole('alert');
    expect(summaryItems()).toEqual(['Selling price must be a number.', 'Margin must be below 100%.']);
    type('Selling price (optional)', '12');
    expect(summaryItems()).toEqual(['Margin must be below 100%.']);
  });
});
