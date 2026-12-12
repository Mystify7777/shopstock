// What the product page says about where a product fits (#33A slice 4c): category, locations,
// tags, the unit beside the quantity, and notes. Services are mocked at the AppContext boundary.

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import ProductDetailPage from './ProductDetailPage.jsx';
import { AppProvider } from '../contexts/AppContext.jsx';

const LISTS = {
  category: [{ id: 'cat-1', name: 'Snacks', archived: false }, { id: 'cat-old', name: 'Old category', archived: true }],
  unit: [{ id: 'unit-1', name: 'Packet', archived: false }, { id: 'unit-kg', name: 'Kg', archived: false }, { id: 'unit-old', name: 'Dozen', archived: true }],
  location: [
    { id: 'loc-1', name: 'Shelf A2', archived: false },
    { id: 'loc-2', name: 'Back Room', archived: false },
    { id: 'loc-old', name: 'Old shelf', archived: true }
  ],
  tag: [{ id: 'tag-1', name: 'popular', archived: false }, { id: 'tag-2', name: 'seasonal', archived: false }]
};

const PRODUCT = { id: 'p1', name: 'Parle-G', quantity: 24, lowStockThreshold: null, lowStockDisabled: false };

function services({ product = PRODUCT, list } = {}) {
  return {
    productService: { listProducts: vi.fn(), getProduct: vi.fn().mockResolvedValue(product) },
    stockEventService: {
      getHistory: vi.fn().mockResolvedValue([]),
      getLatestKnownCost: vi.fn().mockResolvedValue(null),
      wouldOverRemove: vi.fn().mockResolvedValue(false),
      addStock: vi.fn(),
      removeStock: vi.fn(),
      reverseEvent: vi.fn()
    },
    classificationService: { list: list ?? vi.fn((type) => Promise.resolve(LISTS[type])) }
  };
}

function renderDetail(svc) {
  return render(
    <AppProvider services={svc}>
      <MemoryRouter initialEntries={['/products/p1']}>
        <Routes>
          <Route path="/products/:id" element={<ProductDetailPage />} />
        </Routes>
      </MemoryRouter>
    </AppProvider>
  );
}

const loaded = () => screen.findByRole('heading', { level: 1 });

describe('category, locations and tags', () => {
  const full = { ...PRODUCT, categoryId: 'cat-1', locationIds: ['loc-1', 'loc-2'], tagIds: ['tag-2', 'tag-1'] };

  it('shows the category as a label, and locations and tags as named lists of chips', async () => {
    renderDetail(services({ product: full }));
    expect(await screen.findByText('Snacks')).toBeInTheDocument();
    expect(screen.getByText('Category')).toBeInTheDocument();

    const locations = screen.getByRole('list', { name: 'Locations' });
    expect(within(locations).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Shelf A2', 'Back Room']);
    const tags = screen.getByRole('list', { name: 'Tags' });
    expect(within(tags).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['seasonal', 'popular']);
  });

  it('the chips are read-only: nothing in them can be clicked or focused', async () => {
    renderDetail(services({ product: full }));
    await screen.findByText('Snacks');
    const meta = document.querySelector('.product-detail__meta');
    expect(meta.querySelectorAll('a, button, input, select, textarea, [tabindex]')).toHaveLength(0);
  });

  it('shows no names at all for a product with none, and no empty section', async () => {
    renderDetail(services());
    await loaded();
    await waitFor(() => expect(document.querySelector('.product-detail__meta')).toBeNull());
    expect(screen.queryByText('Category')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Locations' })).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Tags' })).not.toBeInTheDocument();
  });

  it('shows only the groups the product has: tags without a category or locations', async () => {
    renderDetail(services({ product: { ...PRODUCT, tagIds: ['tag-1'] } }));
    expect(await screen.findByRole('list', { name: 'Tags' })).toBeInTheDocument();
    expect(screen.queryByText('Category')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Locations' })).not.toBeInTheDocument();
  });

  it('names an archived record and marks it', async () => {
    renderDetail(services({ product: { ...PRODUCT, categoryId: 'cat-old', locationIds: ['loc-old', 'loc-1'] } }));
    expect(await screen.findByText('Old category (archived)')).toBeInTheDocument();
    const locations = screen.getByRole('list', { name: 'Locations' });
    expect(within(locations).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Old shelf (archived)', 'Shelf A2']);
  });

  it('leaves out an id with no record: no raw id, no empty chip, no crash', async () => {
    renderDetail(services({ product: { ...PRODUCT, categoryId: 'gone-cat', locationIds: ['gone-loc', 'loc-2'], tagIds: ['gone-tag'] } }));
    const locations = await screen.findByRole('list', { name: 'Locations' });
    expect(within(locations).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Back Room']);
    expect(screen.queryByText('Category')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Tags' })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/gone-/);
  });

  it('a long name stays in its chip (it can wrap), and the chip is plain text', async () => {
    const longName = 'A very long location name that goes on and on '.repeat(4).trim();
    const svc = services({
      product: { ...PRODUCT, locationIds: ['long'] },
      list: vi.fn((type) => Promise.resolve(type === 'location' ? [{ id: 'long', name: longName, archived: false }] : []))
    });
    renderDetail(svc);
    expect(await screen.findByText(longName)).toBeInTheDocument();
  });
});

describe('the unit beside the quantity', () => {
  it('shows the unit as the shop named it, after the number', async () => {
    renderDetail(services({ product: { ...PRODUCT, unitId: 'unit-kg', quantity: 12.5 } }));
    const unit = await screen.findByText('Kg');
    const row = unit.closest('.product-detail__quantity');
    expect(row).toHaveTextContent(/Quantity\s*12\.5\s*Kg\s*In stock/);
    // The unit sits between the number and the badge, so the badge still reads as the status of the stock.
    expect(row.textContent.indexOf('12.5')).toBeLessThan(row.textContent.indexOf('Kg'));
    expect(row.textContent.indexOf('Kg')).toBeLessThan(row.textContent.indexOf('In stock'));
  });

  it('does not pluralise: a unit is the shop\'s own word', async () => {
    renderDetail(services({ product: { ...PRODUCT, unitId: 'unit-1', quantity: 24 } }));
    const row = (await screen.findByText('Packet')).closest('.product-detail__quantity');
    expect(row).toHaveTextContent('24 Packet');
    expect(row).not.toHaveTextContent('Packets');
  });

  it('marks an archived unit', async () => {
    renderDetail(services({ product: { ...PRODUCT, unitId: 'unit-old' } }));
    expect(await screen.findByText('Dozen (archived)')).toBeInTheDocument();
  });

  it('shows nothing for a unit with no record, and the quantity row is as it was', async () => {
    renderDetail(services({ product: { ...PRODUCT, unitId: 'gone' } }));
    await loaded();
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument());
    const row = document.querySelector('.product-detail__quantity');
    expect(row).toHaveTextContent(/^Quantity\s*24\s*In stock$/);
    expect(document.querySelector('.product-detail__unit')).toBeNull();
  });

  it('the unit is not repeated in the category line, and a product with only a unit gets no meta block', async () => {
    renderDetail(services({ product: { ...PRODUCT, unitId: 'unit-1' } }));
    await screen.findByText('Packet');
    expect(document.querySelector('.product-detail__meta')).toBeNull();
  });
});

describe('notes', () => {
  it('shows a product\'s notes under a Notes heading, keeping its line breaks', async () => {
    renderDetail(services({ product: { ...PRODUCT, notes: 'Best seller\nReorder before exams' } }));
    const heading = await screen.findByRole('heading', { level: 2, name: 'Notes' });
    const text = heading.parentElement.querySelector('p');
    expect(text.textContent).toBe('Best seller\nReorder before exams');
    expect(text.className).toBe(''); // the line breaks come from the notes rule in CSS, not from markup
  });

  it('shows the notes exactly as written: leading and trailing line breaks and spaces are kept', async () => {
    const written = '\n\nBest seller\nReorder before exams\n\n  ';
    renderDetail(services({ product: { ...PRODUCT, notes: written } }));
    const heading = await screen.findByRole('heading', { level: 2, name: 'Notes' });
    expect(heading.parentElement.querySelector('p').textContent).toBe(written);
  });

  it.each([
    ['a leading line break', '\nBest seller'],
    ['a trailing line break', 'Best seller\n'],
    ['leading spaces on the first line', '   indented first line'],
    ['trailing spaces', 'ends with spaces   '],
    ['a blank line in the middle', 'one\n\ntwo'],
    ['tabs and carriage returns', '\tone\r\ntwo\t']
  ])('keeps %s', async (_label, written) => {
    renderDetail(services({ product: { ...PRODUCT, notes: written } }));
    const heading = await screen.findByRole('heading', { level: 2, name: 'Notes' });
    expect(heading.parentElement.querySelector('p').textContent).toBe(written);
  });

  it.each([undefined, null, '', '   ', '\n\n', 42])('no Notes section for notes of %j', async (notes) => {
    renderDetail(services({ product: { ...PRODUCT, notes } }));
    await loaded();
    expect(screen.queryByRole('heading', { name: 'Notes' })).not.toBeInTheDocument();
  });

  it('notes are shown as text, never as markup', async () => {
    renderDetail(services({ product: { ...PRODUCT, notes: '<b>bold</b> & <script>alert(1)</script>' } }));
    const heading = await screen.findByRole('heading', { name: 'Notes' });
    expect(heading.parentElement.querySelector('p').textContent).toBe('<b>bold</b> & <script>alert(1)</script>');
    expect(heading.parentElement.querySelector('b, script')).toBeNull();
  });

  it('comes before the stock history', async () => {
    renderDetail(services({ product: { ...PRODUCT, notes: 'n' } }));
    const notes = await screen.findByRole('heading', { name: 'Notes' });
    const history = screen.getByRole('heading', { name: 'Stock History' });
    expect(notes.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('when the names cannot be read', () => {
  it('a failing lookup shows no names, and no alert, no spinner and no change to the rest of the page', async () => {
    const svc = services({
      product: { ...PRODUCT, categoryId: 'cat-1', unitId: 'unit-1', locationIds: ['loc-1'], notes: 'still shown' },
      list: vi.fn().mockRejectedValue(new Error('db'))
    });
    renderDetail(svc);
    await screen.findByRole('heading', { name: 'Notes' }); // the rest of the page is there
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Snacks')).not.toBeInTheDocument();
    expect(document.querySelector('.product-detail__quantity')).toHaveTextContent(/^Quantity\s*24\s*In stock$/);
    expect(screen.getByRole('link', { name: 'Edit Product' })).toBeInTheDocument();
  });

  it('with no classification service at all, the page works as it always did', async () => {
    const svc = services({ product: { ...PRODUCT, categoryId: 'cat-1' } });
    delete svc.classificationService;
    renderDetail(svc);
    await loaded();
    expect(screen.queryByText('Category')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('while the names load there is no loading text for them', async () => {
    let release;
    const svc = services({
      product: { ...PRODUCT, categoryId: 'cat-1' },
      list: vi.fn(() => new Promise((resolve) => { release = () => resolve([]); }))
    });
    renderDetail(svc);
    await loaded();
    expect(screen.queryByText(/loading/i)).not.toBeInTheDocument();
    release?.();
  });

  it('names appear once the lists arrive, without a reload of the product', async () => {
    const svc = services({ product: { ...PRODUCT, categoryId: 'cat-1' } });
    renderDetail(svc);
    expect(await screen.findByText('Snacks')).toBeInTheDocument();
    expect(svc.productService.getProduct).toHaveBeenCalledTimes(1);
  });
});

describe('what it asks for', () => {
  it('loads all four lists, archived records included', async () => {
    const svc = services({ product: { ...PRODUCT, categoryId: 'cat-1' } });
    renderDetail(svc);
    await screen.findByText('Snacks');
    expect(svc.classificationService.list.mock.calls.map(([type, options]) => [type, options])).toEqual([
      ['category', { includeArchived: true }],
      ['unit', { includeArchived: true }],
      ['location', { includeArchived: true }],
      ['tag', { includeArchived: true }]
    ]);
  });
});
