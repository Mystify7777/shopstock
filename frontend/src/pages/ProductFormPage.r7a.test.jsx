// Redesign R7a: the product form's errors are the shared danger notice, its
// fieldset/legend grouping and ARIA wiring are intact, and its actions are one
// primary Save plus a quiet Cancel link. Validation, saving, the unchanged-save
// path and Cancel's destinations are pinned by ProductFormPage.test.jsx. (#33A:
// the form grew from two fields to the full product form, so the calls it makes
// changed: it saves through stockEventService.createProductWithOpeningStock and
// productService.applyProductEdit, and it checks the entered values itself before
// calling either. The tests below that depended on that are updated and named in
// the change that did it.) The Product Detail page's stock forms use the same
// shared danger notice (R10 Phase 3 retired their old .form-errors look); that is
// checked here too, from the other side.

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import ProductFormPage from './ProductFormPage.jsx';
import ProductDetailPage from './ProductDetailPage.jsx';
import { AppProvider } from '../contexts/AppContext.jsx';
import { captureConsoleError } from '../../tests/helpers/captureConsoleError.js';

const EXISTING = { id: 'p1', name: 'Parle-G', notes: 'Orange pack', quantity: 5 };
const INTERACTIVE = 'a, button, input, select, textarea, summary, [tabindex], [role="button"]';

function renderForm(productService, path = '/products/new') {
  return render(
    <AppProvider services={{ productService, stockEventService: productService, classificationService: productService }}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/products/new" element={<ProductFormPage />} />
          <Route path="/products/:id/edit" element={<ProductFormPage />} />
          <Route path="/products/:id" element={<div>Product detail</div>} />
          <Route path="/products" element={<div>Product list</div>} />
        </Routes>
      </MemoryRouter>
    </AppProvider>
  );
}
// One double for the three services the page uses (see ProductFormPage.test.jsx).
const service = (over = {}) => ({
  listProducts: vi.fn(),
  getProduct: vi.fn().mockResolvedValue(EXISTING),
  createProductWithOpeningStock: vi.fn().mockResolvedValue({ product: { id: 'new' }, event: null, errors: [] }),
  applyProductEdit: vi.fn().mockResolvedValue({ product: EXISTING, errors: [] }),
  getCostSummary: vi.fn().mockResolvedValue({ latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 0, coverage: 'none' }),
  list: vi.fn().mockResolvedValue([]),
  ...over
});
const submitEmpty = async (svc = service()) => {
  renderForm(svc);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  return { svc, alert: await screen.findByRole('alert') };
};

describe('form errors are the shared danger notice', () => {
  it('a validation error is a notice.notice--danger alert with its list, and not a .form-errors block', async () => {
    const { alert } = await submitEmpty();
    expect(alert).toHaveClass('notice', 'notice--danger');
    expect(alert).toHaveAttribute('id', 'product-form-errors');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.tagName).toBe('DIV');
    expect(within(alert).getByRole('listitem')).toHaveTextContent('Product needs a name or photo.');
    expect(document.querySelector('.form-errors')).toBeNull();
  });

  it('several errors are several list items, in order', async () => {
    const svc = service({ createProductWithOpeningStock: vi.fn().mockResolvedValue({ product: null, event: null, errors: ['One.', 'Two.'] }) });
    renderForm(svc);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Soap' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['One.', 'Two.']);
  });

  it('the form\'s own checks give several list items too, in field order', async () => {
    renderForm(service());
    fireEvent.change(screen.getByLabelText('Selling price (optional)'), { target: { value: '-1' } });
    fireEvent.change(screen.getByLabelText('Target margin % (optional)'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Product needs a name or photo.',
      'Selling price cannot be negative.',
      'Margin must be below 100%.'
    ]);
  });

  it('keeps the wiring: the Name input is invalid and described by the help text and its own message, and the alert summarises', async () => {
    const { alert } = await submitEmpty();
    const name = screen.getByLabelText('Name');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    // The summary is the alert at the top; the Name field's own message is tied to the input.
    expect(alert).toHaveAttribute('id', 'product-form-errors');
    expect(name.getAttribute('aria-describedby').split(' ')).toEqual(['product-name-help', 'product-name-error']);
    expect(document.getElementById('product-name-error')).toHaveTextContent('Product needs a name or photo.');
    const notes = screen.getByLabelText('Notes (optional)');
    expect(notes).not.toHaveAttribute('aria-invalid');
    expect(notes.getAttribute('aria-describedby')).toBe('product-notes-help');
  });

  it('a save failure is the same notice (a paragraph alert), described by the Save button, with the values kept', async () => {
    const restore = captureConsoleError('Saving the product failed.');
    const svc = service({ createProductWithOpeningStock: vi.fn().mockRejectedValue(new Error('disk full')) });
    renderForm(svc);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Parle-G' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveClass('notice', 'notice--danger');
    expect(alert).toHaveAttribute('id', 'product-form-save-error');
    expect(alert.tagName).toBe('P');
    expect(alert).toHaveTextContent(/couldn.t save this product/i);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-describedby', 'product-form-save-error');
    expect(screen.getByLabelText('Name')).toHaveValue('Parle-G');
    expect(document.querySelector('.form-errors')).toBeNull();
    expect(restore).toHaveBeenCalledTimes(1);
  });
});

describe('the product detail page uses the same shared danger notice (R10 Phase 3)', () => {
  it('its Add Stock validation error is a notice--danger, with .form-errors kept only as a layout hook', async () => {
    const productService = { listProducts: vi.fn(), getProduct: vi.fn().mockResolvedValue({ id: 'p1', name: 'Parle-G', quantity: 10 }) };
    const stockEventService = {
      getHistory: vi.fn().mockResolvedValue([]),
      getLatestKnownCost: vi.fn().mockResolvedValue(null),
      wouldOverRemove: vi.fn().mockResolvedValue(false),
      addStock: vi.fn().mockResolvedValue({ event: null, errors: ['Quantity must be greater than 0.'] })
    };
    render(
      <AppProvider services={{ productService, stockEventService }}>
        <MemoryRouter initialEntries={['/products/p1']}>
          <Routes>
            <Route path="/products/:id" element={<ProductDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AppProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Add Stock' }));
    fireEvent.change(await screen.findByLabelText('Quantity'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('id', 'add-form-errors');
    expect(alert).toHaveClass('notice', 'notice--danger', 'form-errors');
  });
});

describe('fieldset and legend semantics survive the visual change', () => {
  it('Product details is a real fieldset with a legend as its first child, holding both fields', async () => {
    renderForm(service());
    const group = screen.getByRole('group', { name: 'Product details' });
    expect(group.tagName).toBe('FIELDSET');
    expect(group.firstElementChild.tagName).toBe('LEGEND');
    expect(group.firstElementChild).toHaveTextContent('Product details');
    expect(within(group).getByLabelText('Name')).toBeInTheDocument();
    expect(within(group).getByLabelText('Notes (optional)')).toBeInTheDocument();
  });

  it('has the product form\'s fields and nothing for what is not built: no photo, no expiry, no quantity of its own', async () => {
    renderForm(service());
    await screen.findByLabelText('Category (optional)'); // the lists have loaded
    const form = document.querySelector('form');
    const ids = [...form.querySelectorAll('input, textarea, select')].map((el) => el.id);
    expect(ids).toEqual([
      'product-name', 'product-notes', 'product-category', 'product-unit',
      'opening-quantity', 'opening-cost', 'opening-purchase-date',
      'product-selling-price', 'product-margin', 'product-low-stock', 'product-low-stock-off'
    ]);
    expect(form.querySelector('input[type="file"]')).toBeNull();
    expect(form.innerHTML).not.toMatch(/expir|photo|barcode/i);
  });

  it('the optional parts start closed, so a basic product is a name and Save', () => {
    renderForm(service());
    const sections = [...document.querySelectorAll('details.product-form__section')];
    expect(sections.map((d) => d.querySelector('summary .product-form__section-title').textContent)).toEqual([
      'Opening stock (optional)', 'Pricing (optional)', 'Low-stock alert (optional)'
    ]);
    expect(sections.every((d) => !d.open)).toBe(true);
  });

  it('every control keeps its label and its help text', () => {
    renderForm(service());
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-describedby', 'product-name-help');
    expect(document.getElementById('product-name-help')).toHaveTextContent('The name you’ll look for when searching.');
    expect(document.getElementById('product-notes-help')).toHaveTextContent('Anything worth remembering about this product.');
  });
});

describe('actions: one primary Save, a quiet Cancel link', () => {
  it('Save is the only primary action and a submit button; Cancel is the only other control and is a link', () => {
    renderForm(service());
    const actions = document.querySelector('.product-form__actions');
    const save = within(actions).getByRole('button', { name: 'Save' });
    expect(save).toHaveClass('primary-action');
    expect(save).toHaveAttribute('type', 'submit');
    expect(document.querySelectorAll('.primary-action')).toHaveLength(1);
    expect(actions.querySelectorAll(INTERACTIVE)).toHaveLength(2);
    const cancel = within(actions).getByRole('link', { name: 'Cancel' });
    expect(cancel).toHaveClass('product-form__cancel');
    expect(cancel.querySelector(INTERACTIVE)).toBeNull();
  });

  it('Cancel goes to the list when adding', () => {
    renderForm(service());
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/products');
  });

  it('Cancel goes back to the product when editing', async () => {
    renderForm(service(), '/products/p1/edit');
    await screen.findByRole('heading', { name: 'Edit Product' });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/products/p1'));
  });
});
