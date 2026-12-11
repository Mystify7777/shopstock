/**
 * Category, unit, locations and tags (all optional).
 *
 * The choices come from the shop's own lists (units, categories, locations and tags that
 * the shop has added). Creating a new one is not done here; the existing list screens do
 * that. Nothing stored on the product is ever dropped silently:
 *   - an ARCHIVED record that is already selected stays visible, labelled "(archived)";
 *   - an id that no longer matches any record stays visible as "Removed <thing>", so it
 *     can be taken off on purpose instead of vanishing.
 * Archived records are not offered for new selections.
 *
 * @param {object} props
 * @param {object} props.values   The form values.
 * @param {(field: string, value: any) => void} props.onChange
 * @param {{ status: string, data?: Record<string, object[]>, reload: () => void }} props.lists
 */
const THINGS = {
  category: { singular: 'category', plural: 'categories' },
  unit: { singular: 'unit', plural: 'units' },
  location: { singular: 'location', plural: 'locations' },
  tag: { singular: 'tag', plural: 'tags' }
};

const labelOf = (record, singular) => {
  if (!record) return `Removed ${singular}`;
  return record.archived ? `${record.name} (archived)` : record.name;
};

function ListSelect({ id, label, type, selectedId, records, onChange }) {
  const { singular } = THINGS[type];
  const selected = records.find((record) => record.id === selectedId);
  const choices = records.filter((record) => !record.archived || record.id === selectedId);

  return (
    <div className="product-form__field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={selectedId} onChange={(event) => onChange(event.target.value)}>
        <option value="">None</option>
        {choices.map((record) => (
          <option key={record.id} value={record.id}>
            {labelOf(record, singular)}
          </option>
        ))}
        {selectedId && !selected && <option value={selectedId}>{labelOf(null, singular)}</option>}
      </select>
    </div>
  );
}

function ChipPicker({ type, label, selectedIds, records, onChange }) {
  const { singular, plural } = THINGS[type];
  const remaining = records.filter((record) => !record.archived && !selectedIds.includes(record.id));
  const nameId = `product-${type}-chips`;

  return (
    <div className="product-form__field" role="group" aria-labelledby={nameId}>
      <span id={nameId} className="product-form__label">
        {label}
      </span>

      {selectedIds.length > 0 && (
        <div className="product-form__chips">
          {selectedIds.map((id) => {
            const text = labelOf(records.find((record) => record.id === id), singular);
            return (
              <button
                key={id}
                type="button"
                className="product-form__chip"
                aria-label={`Remove ${text}`}
                onClick={() => onChange(selectedIds.filter((other) => other !== id))}
              >
                {text} <span aria-hidden="true">&times;</span>
              </button>
            );
          })}
        </div>
      )}

      {remaining.length > 0 ? (
        <details className="product-form__add">
          <summary className="product-form__chip product-form__chip--add">+ Add {singular}</summary>
          <div className="product-form__choices">
            {remaining.map((record) => (
              <label key={record.id} className="product-form__check">
                <input type="checkbox" checked={false} onChange={() => onChange([...selectedIds, record.id])} />
                {record.name}
              </label>
            ))}
          </div>
        </details>
      ) : (
        <p className="product-form__help">
          {records.length === 0 ? `There are no ${plural} to choose from yet.` : `Every ${singular} is already added.`}
        </p>
      )}
    </div>
  );
}

export default function ClassificationFields({ values, onChange, lists }) {
  return (
    <fieldset className="product-form__group">
      <legend>Where it fits</legend>

      {lists.status === 'loading' && <p role="status" className="product-form__help">Loading your lists…</p>}

      {lists.status === 'error' && (
        <div role="alert" className="notice notice--danger">
          <p>We couldn&rsquo;t load your categories, units, locations and tags. What is already set stays as it is.</p>
          <button type="button" className="quiet-action" onClick={lists.reload}>
            Try again
          </button>
        </div>
      )}

      {lists.status === 'success' && (
        <>
          <ListSelect
            id="product-category"
            label="Category (optional)"
            type="category"
            selectedId={values.categoryId}
            records={lists.data.category}
            onChange={(value) => onChange('categoryId', value)}
          />
          <ListSelect
            id="product-unit"
            label="Unit (optional)"
            type="unit"
            selectedId={values.unitId}
            records={lists.data.unit}
            onChange={(value) => onChange('unitId', value)}
          />
          <ChipPicker
            type="location"
            label="Locations (optional)"
            selectedIds={values.locationIds}
            records={lists.data.location}
            onChange={(ids) => onChange('locationIds', ids)}
          />
          <ChipPicker
            type="tag"
            label="Tags (optional)"
            selectedIds={values.tagIds}
            records={lists.data.tag}
            onChange={(ids) => onChange('tagIds', ids)}
          />
        </>
      )}
    </fieldset>
  );
}
