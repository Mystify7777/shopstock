import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom';
import ProductFormPage from './ProductFormPage.jsx';
import { AppProvider } from '../contexts/AppContext.jsx';
import { captureConsoleError } from '../../tests/helpers/captureConsoleError.js';

// The services are mocked here -- the real service -> repository -> Dexie path is covered
// by the service and repository tests (productService, stockEventService,
// productFormModel.integration). One double stands in for the three services the page
// uses, each of them reached through AppContext:
//   productService          getProduct, applyProductEdit
//   stockEventService       createProductWithOpeningStock, getCostSummary
//   classificationService   list

const NO_COST = { latestCost: null, averageKnownCost: null, knownCostQuantity: 0, totalQuantity: 0, coverage: 'none' };

function makeMockService(overrides = {}) {
  return {
    listProducts: vi.fn(),
    getProduct: vi.fn(),
    createProductWithOpeningStock: vi.fn(),
    applyProductEdit: vi.fn(),
    getCostSummary: vi.fn().mockResolvedValue(NO_COST),
    list: vi.fn().mockResolvedValue([]),
    ...overrides
  };
}

function DetailStub() {
  const { id } = useParams();
  return <div>Product detail: {id}</div>;
}

function renderAt(productService, path) {
  return render(
    <AppProvider services={{ productService, stockEventService: productService, classificationService: productService }}>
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

const renderCreate = (productService) => renderAt(productService, '/products/new');
const renderEdit = (productService, id) => renderAt(productService, `/products/${id}/edit`);

// An existing product service double for edit tests.
function editService(existing, overrides = {}) {
  return makeMockService({
    getProduct: vi.fn().mockResolvedValue(existing),
    applyProductEdit: vi.fn().mockResolvedValue({ product: existing, errors: [] }),
    ...overrides
  });
}

async function waitForEditForm() {
  await screen.findByRole('heading', { name: 'Edit Product' });
}

const SAVE_FAILED = /couldn.t save this product/i;

describe('ProductFormPage', () => {
  // ===========================================================================
  // Create mode
  // ===========================================================================

  describe('create', () => {
    it('renders create context with empty name and notes fields', () => {
      renderCreate(makeMockService());

      expect(screen.getByRole('heading', { name: 'Add Product' })).toBeInTheDocument();
      const save = screen.getByRole('button', { name: 'Save' });
      expect(save).toHaveClass('primary-action');
      expect(save.tagName).toBe('BUTTON');
      expect(screen.queryByText('Edit Product')).not.toBeInTheDocument();
      expect(screen.getByLabelText(/name/i)).toHaveValue('');
      expect(screen.getByLabelText(/notes/i)).toHaveValue('');
      expect(screen.getByRole('group', { name: 'Product details' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('does not call the service until the form is submitted', () => {
      const productService = makeMockService();
      renderCreate(productService);
      expect(productService.getProduct).not.toHaveBeenCalled();
      expect(productService.createProductWithOpeningStock).not.toHaveBeenCalled();
    });

    it('submits name and notes and navigates to the new product detail', async () => {
      const productService = makeMockService({
        createProductWithOpeningStock: vi.fn().mockResolvedValue({
          product: { id: 'new-id', name: 'Parle-G', notes: 'crunchy' },
          errors: []
        })
      });
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Parle-G' } });
      fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: 'crunchy' } });
      fireEvent.click(screen.getByText('Save'));

      await waitFor(() => {
        expect(productService.createProductWithOpeningStock).toHaveBeenCalledWith({
          fields: expect.objectContaining({ name: 'Parle-G', notes: 'crunchy' }),
          openingStock: null
        });
      });
      expect(await screen.findByText('Product detail: new-id')).toBeInTheDocument();
    });

    it('trims the name before creating', async () => {
      const productService = makeMockService({
        createProductWithOpeningStock: vi.fn().mockResolvedValue({ product: { id: 'n1' }, errors: [] })
      });
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '  Parle-G  ' } });
      fireEvent.click(screen.getByText('Save'));

      await waitFor(() => {
        expect(productService.createProductWithOpeningStock).toHaveBeenCalledWith({
          fields: expect.objectContaining({ name: 'Parle-G', notes: '' }),
          openingStock: null
        });
      });
    });

    it('shows the validation message at the top and at the Name field, linked to the input, and stays on the form', async () => {
      const productService = makeMockService();
      renderCreate(productService);

      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Product needs a name or photo.');

      const nameInput = screen.getByLabelText(/name/i);
      expect(nameInput).toHaveAttribute('aria-invalid', 'true');
      expect(nameInput.getAttribute('aria-describedby')).toContain('product-name-error');
      expect(document.getElementById('product-name-error')).toHaveTextContent('Product needs a name or photo.');
      // Nothing was sent anywhere: the form refuses before calling a service.
      expect(productService.createProductWithOpeningStock).not.toHaveBeenCalled();
      expect(screen.queryByText(/Product detail:/)).not.toBeInTheDocument();
      expect(screen.queryByText('Product list')).not.toBeInTheDocument();
      // Not the save-failure message.
      expect(screen.queryByText(SAVE_FAILED)).not.toBeInTheDocument();
    });

    it('a whitespace-only name is refused by the form and nothing is sent', async () => {
      const productService = makeMockService();
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '   ' } });
      fireEvent.click(screen.getByText('Save'));

      await screen.findByRole('alert');
      expect(productService.createProductWithOpeningStock).not.toHaveBeenCalled();
    });

    it('a problem the service reports is shown in the summary, and the entered values stay', async () => {
      const productService = makeMockService({
        createProductWithOpeningStock: vi.fn().mockResolvedValue({ product: null, event: null, errors: ['One.', 'Two.'] })
      });
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Soap' } });
      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['One.', 'Two.']);
      expect(screen.getByLabelText(/name/i)).toHaveValue('Soap');
      expect(screen.queryByText(/Product detail:/)).not.toBeInTheDocument();
    });

    it('clears a previous validation error when resubmitting', async () => {
      const createProductWithOpeningStock = vi.fn().mockResolvedValue({ product: { id: 'n2' }, errors: [] });
      renderCreate(makeMockService({ createProductWithOpeningStock }));

      fireEvent.click(screen.getByText('Save'));
      await screen.findByRole('alert');

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Soap' } });
      fireEvent.click(screen.getByText('Save'));

      expect(await screen.findByText('Product detail: n2')).toBeInTheDocument();
      expect(createProductWithOpeningStock).toHaveBeenCalledTimes(1);
    });

    it('shows a friendly save failure, keeps the entered values and resets saving', async () => {
      const consoleError = captureConsoleError('Saving the product failed.');
      const productService = makeMockService({
        createProductWithOpeningStock: vi.fn().mockRejectedValue(new Error('offline: write failed'))
      });
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Parle-G' } });
      fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: 'crunchy' } });
      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(SAVE_FAILED);
      expect(screen.queryByText(/offline: write failed/)).not.toBeInTheDocument();

      // entered data preserved, form not reset, button usable again
      expect(screen.getByLabelText(/name/i)).toHaveValue('Parle-G');
      expect(screen.getByLabelText(/notes/i)).toHaveValue('crunchy');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(screen.queryByText(/Product detail:/)).not.toBeInTheDocument();
      // not shown as a validation error on the input
      expect(screen.getByLabelText(/name/i)).not.toHaveAttribute('aria-invalid');
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        'Saving the product failed.',
        expect.objectContaining({ message: 'offline: write failed' })
      );
    });

    it('disables the button and shows Saving… while the save is in flight', async () => {
      let resolveCreate;
      const productService = makeMockService({
        createProductWithOpeningStock: vi.fn().mockReturnValue(new Promise((resolve) => (resolveCreate = resolve)))
      });
      renderCreate(productService);

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Soap' } });
      fireEvent.click(screen.getByText('Save'));

      const busy = await screen.findByRole('button', { name: 'Saving…' });
      expect(busy).toBeDisabled();
      fireEvent.submit(busy.closest('form'));
      expect(productService.createProductWithOpeningStock).toHaveBeenCalledTimes(1);

      resolveCreate({ product: { id: 'n3' }, errors: [] });
      expect(await screen.findByText('Product detail: n3')).toBeInTheDocument();
    });

    it('Cancel is a link to the Products list', () => {
      renderCreate(makeMockService());
      const cancel = screen.getByRole('link', { name: 'Cancel' });
      expect(cancel).toHaveAttribute('href', '/products');
      fireEvent.click(cancel);
      expect(screen.getByText('Product list')).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Edit mode
  // ===========================================================================

  describe('edit', () => {
    const existing = { id: 'p1', name: 'Good Day', notes: 'buttery', quantity: 5 };

    it('shows a loading state, then the form with existing values and edit context', async () => {
      renderEdit(editService(existing), 'p1');

      expect(screen.getByRole('status')).toHaveTextContent('Loading product…');
      await waitForEditForm();
      expect(screen.queryByText('Add Product')).not.toBeInTheDocument();
      expect(screen.getByLabelText(/name/i)).toHaveValue('Good Day');
      expect(screen.getByLabelText(/notes/i)).toHaveValue('buttery');
    });

    it('loads the product by the route id', async () => {
      const productService = editService(existing);
      renderEdit(productService, 'p1');
      await waitForEditForm();
      expect(productService.getProduct).toHaveBeenCalledWith('p1');
    });

    it('navigates to the same product detail after a successful edit', async () => {
      const productService = editService(existing, {
        applyProductEdit: vi.fn().mockResolvedValue({ product: { ...existing, name: 'Good Day Deluxe' }, errors: [] })
      });
      renderEdit(productService, 'p1');
      await waitForEditForm();

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Good Day Deluxe' } });
      fireEvent.click(screen.getByText('Save'));

      expect(await screen.findByText('Product detail: p1')).toBeInTheDocument();
    });

    it('shows the validation message at the top and at the Name field, and stays on the form', async () => {
      const productService = editService(existing);
      renderEdit(productService, 'p1');
      await waitForEditForm();

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '' } });
      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Product needs a name or photo.');
      expect(screen.getByLabelText(/name/i).getAttribute('aria-describedby')).toContain('product-name-error');
      expect(screen.getByLabelText(/name/i)).toHaveValue('');
      expect(productService.applyProductEdit).not.toHaveBeenCalled();
      expect(screen.queryByText(/Product detail:/)).not.toBeInTheDocument();
    });

    it('shows a not-found state when the product does not exist', async () => {
      renderEdit(makeMockService({ getProduct: vi.fn().mockResolvedValue(undefined) }), 'missing-id');

      expect(await screen.findByText(/product not found/i)).toBeInTheDocument();
      expect(screen.queryByLabelText(/name/i)).not.toBeInTheDocument();
    });

    // 7H D3: the error list was a <ul role="alert">, which replaces the list's own role.
    it('announces validation errors with a div alert that contains a real list, and keeps the field link', async () => {
      renderCreate(makeMockService());
      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(alert.tagName).toBe('DIV');
      expect(alert).toHaveAttribute('id', 'product-form-errors');
      const list = within(alert).getByRole('list');
      expect(list).not.toHaveAttribute('role');
      expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Product needs a name or photo.']);
      expect(document.querySelectorAll('ul[role], ol[role]')).toHaveLength(0);
      expect(screen.getByLabelText(/name/i).getAttribute('aria-describedby')).toContain('product-name-error');
    });

    // 7H D5: the edit form's not-found state had no page-level heading.
    it('the missing-product state has exactly one h1 naming the page (Edit Product), separate from the alert', async () => {
      renderEdit(makeMockService({ getProduct: vi.fn().mockResolvedValue(undefined) }), 'missing-id');
      const alert = await screen.findByRole('alert');
      const headings = screen.getAllByRole('heading', { level: 1 });
      expect(headings).toHaveLength(1);
      expect(headings[0]).toHaveTextContent('Edit Product');
      expect(alert).toHaveTextContent(/^Product not found\.$/);
      expect(alert).not.toContainElement(headings[0]);
    });

    it('offers a working way back to Products from the not-found state', async () => {
      renderEdit(makeMockService({ getProduct: vi.fn().mockResolvedValue(undefined) }), 'missing-id');

      // the alert keeps exactly the original message
      expect(await screen.findByRole('alert')).toHaveTextContent(/^Product not found\.$/);
      fireEvent.click(screen.getByRole('link', { name: 'Back to Products' }));
      expect(screen.getByText('Product list')).toBeInTheDocument();
    });

    it('shows a friendly load error without the raw message, and Try again recovers', async () => {
      const getProduct = vi
        .fn()
        .mockRejectedValueOnce(new Error('network unavailable'))
        .mockResolvedValueOnce(existing);
      renderEdit(makeMockService({ getProduct }), 'p1');

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent("We couldn't load this product.");
      expect(screen.queryByText(/network unavailable/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/name/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

      await waitForEditForm();
      expect(screen.getByLabelText(/name/i)).toHaveValue('Good Day');
      expect(getProduct).toHaveBeenCalledTimes(2);
    });

    it('shows a friendly save failure, keeps the entered values and resets saving', async () => {
      const consoleError = captureConsoleError('Saving the product failed.');
      const productService = editService(existing, {
        applyProductEdit: vi.fn().mockRejectedValue(new Error('productRepository.update() may not modify quantity.'))
      });
      renderEdit(productService, 'p1');
      await waitForEditForm();

      fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Good Day Deluxe' } });
      fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: 'new note' } });
      fireEvent.click(screen.getByText('Save'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(SAVE_FAILED);
      expect(screen.queryByText(/may not modify quantity/)).not.toBeInTheDocument();
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        'Saving the product failed.',
        expect.objectContaining({ message: 'productRepository.update() may not modify quantity.' })
      );

      expect(screen.getByLabelText(/name/i)).toHaveValue('Good Day Deluxe');
      expect(screen.getByLabelText(/notes/i)).toHaveValue('new note');
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(screen.queryByText(/Product detail:/)).not.toBeInTheDocument();
    });

    it('Cancel is a link back to the same product detail', async () => {
      renderEdit(editService(existing), 'p1');
      await waitForEditForm();

      const cancel = screen.getByRole('link', { name: 'Cancel' });
      expect(cancel).toHaveAttribute('href', '/products/p1');
      fireEvent.click(cancel);
      expect(screen.getByText('Product detail: p1')).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Dirty-only patch (edit): the form sends only what changed
  // ===========================================================================

  describe('edit: dirty-only patch', () => {
    const existing = { id: 'p1', name: 'Good Day', notes: 'buttery', quantity: 5 };

    async function submitEdit(product, change) {
      const productService = editService(product);
      renderEdit(productService, product.id);
      await waitForEditForm();
      change();
      fireEvent.click(screen.getByText('Save'));
      return productService;
    }

    it('changing only the name sends only name', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Good Day Deluxe' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(existing.id, { name: 'Good Day Deluxe' });
    });

    it('changing only the notes sends only notes', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: 'crispy' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(existing.id, { notes: 'crispy' });
    });

    it('changing both sends both', async () => {
      const svc = await submitEdit(existing, () => {
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Marie' } });
        fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: 'plain' } });
      });
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(existing.id, { name: 'Marie', notes: 'plain' });
    });

    it('submitting unchanged values does not call update and goes to the detail page', async () => {
      const svc = await submitEdit(existing, () => {});
      expect(await screen.findByText('Product detail: p1')).toBeInTheDocument();
      expect(svc.applyProductEdit).not.toHaveBeenCalled();
      expect(svc.createProductWithOpeningStock).not.toHaveBeenCalled();
    });

    it('a photo-only product (null name) saved untouched makes no write', async () => {
      const photoOnly = { id: 'p2', name: null, photoRef: 'photo-1', notes: null, quantity: 0 };
      const svc = await submitEdit(photoOnly, () => {});
      expect(await screen.findByText('Product detail: p2')).toBeInTheDocument();
      expect(svc.applyProductEdit).not.toHaveBeenCalled();
    });

    it('a photo-only product gaining a name sends only name', async () => {
      const photoOnly = { id: 'p2', name: null, photoRef: 'photo-1', notes: null, quantity: 0 };
      const svc = await submitEdit(photoOnly, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Mystery biscuit' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(photoOnly.id, { name: 'Mystery biscuit' });
    });

    it('surrounding whitespace in a changed name is trimmed before submission', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '  Marie  ' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(existing.id, { name: 'Marie' });
    });

    it('adding only surrounding whitespace to the name is not a change', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '  Good Day ' } })
      );
      expect(await screen.findByText('Product detail: p1')).toBeInTheDocument();
      expect(svc.applyProductEdit).not.toHaveBeenCalled();
    });

    it('a whitespace-only name on a photo-only product is not a change', async () => {
      const photoOnly = { id: 'p2', name: null, photoRef: 'photo-1', notes: null, quantity: 0 };
      const svc = await submitEdit(photoOnly, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: '   ' } })
      );
      expect(await screen.findByText('Product detail: p2')).toBeInTheDocument();
      expect(svc.applyProductEdit).not.toHaveBeenCalled();
    });

    it('a missing note and an empty note are the same (no notes change)', async () => {
      const noNotes = { id: 'p3', name: 'Soap', notes: null, quantity: 1 };
      const svc = await submitEdit(noNotes, () => {});
      expect(await screen.findByText('Product detail: p3')).toBeInTheDocument();
      expect(svc.applyProductEdit).not.toHaveBeenCalled();
    });

    it('clearing existing notes sends an empty notes value', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: '' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      expect(svc.applyProductEdit).toHaveBeenCalledWith(existing.id, { notes: '' });
    });

    it('never sends quantity or other fields, and names the product by id so the edit applies to the latest stored copy', async () => {
      const svc = await submitEdit(existing, () =>
        fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'X' } })
      );
      await waitFor(() => expect(svc.applyProductEdit).toHaveBeenCalledTimes(1));
      const [productId, patch] = svc.applyProductEdit.mock.calls[0];
      expect(productId).toBe('p1');
      expect(Object.keys(patch)).toEqual(['name']);
    });
  });
});
